/**
 * IM 机器人指令路由器：处理 `/pair` 配对授权、内置斜杠命令（`/help`、`/status`、`/new`、`/stop`、`/sessions`、`/switch`）与审批/提问回复。
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  HostSnapshot,
  ImBotPlatform,
  PendingInteraction,
  WebviewToHost,
} from '@harness-deck/shared';
import { parseApprovalReply, parseQuestionReply } from './imInteractionCodec.ts';
import type { ImBotAdapter, ImBotInboundMessage } from './types.ts';

const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIRING_CODE_LENGTH = 6;
export const PAIRING_TTL_MS = 5 * 60 * 1000;
export const PAIRING_MAX_ATTEMPTS = 5;

export interface ActivePairing {
  readonly code: string;
  readonly expiresAt: number;
  readonly platform?: ImBotPlatform;
  failedAttempts: number;
}

export function generatePairingCode(): string {
  const bytes = randomBytes(PAIRING_CODE_LENGTH);
  let out = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) {
    out += PAIRING_ALPHABET[bytes[i]! % PAIRING_ALPHABET.length];
  }
  return out;
}

export function safeEqualText(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface ImPairCommandContext {
  readonly locale: () => 'zh' | 'en';
  readonly now: () => number;
  readonly getPairing: () => ActivePairing | undefined;
  readonly clearPairing: () => void;
  readonly expirePairing: () => void;
  readonly bindUser: (msg: ImBotInboundMessage, now: number) => Promise<void>;
}

export interface ImSlashCommandContext {
  readonly locale: () => 'zh' | 'en';
  readonly getSnapshot: () => HostSnapshot | undefined;
  readonly ensureBackendStarted: () => void;
  readonly finalizeActiveReplySilently: () => void;
  readonly dispatchMessage: (message: WebviewToHost) => void;
}

export async function handlePairCommand(
  ctx: ImPairCommandContext,
  adapter: ImBotAdapter,
  msg: ImBotInboundMessage,
  code: string,
): Promise<void> {
  const zh = ctx.locale() === 'zh';
  const now = ctx.now();
  if (!code) {
    await adapter.sendMessage(
      msg.chatId,
      zh ? '用法：`/pair <6位配对码>`' : 'Usage: `/pair <6-char-code>`',
      msg.replyContext,
    );
    return;
  }
  const pairing = ctx.getPairing();
  if (!pairing || now >= pairing.expiresAt) {
    ctx.expirePairing();
    await adapter.sendMessage(
      msg.chatId,
      zh
        ? '配对码不存在或已过期，请在 Halo 设置中重新生成。'
        : 'Pairing code is missing or expired. Please generate a new one in Halo Settings.',
      msg.replyContext,
    );
    return;
  }
  if (pairing.platform && pairing.platform !== msg.platform) {
    await adapter.sendMessage(
      msg.chatId,
      zh ? '该配对码仅限指定平台使用。' : 'This pairing code is restricted to another platform.',
      msg.replyContext,
    );
    return;
  }
  if (!safeEqualText(code, pairing.code)) {
    pairing.failedAttempts += 1;
    if (pairing.failedAttempts >= PAIRING_MAX_ATTEMPTS) {
      ctx.clearPairing();
      await adapter.sendMessage(
        msg.chatId,
        zh
          ? '配对码错误次数过多已自动作废，请在 Halo 重新生成。'
          : 'Too many failed attempts; pairing code revoked.',
        msg.replyContext,
      );
      return;
    }
    const left = PAIRING_MAX_ATTEMPTS - pairing.failedAttempts;
    await adapter.sendMessage(
      msg.chatId,
      zh ? `配对码不正确（剩余 ${left} 次尝试）。` : `Invalid pairing code (${left} attempts left).`,
      msg.replyContext,
    );
    return;
  }

  // 验证成功：作废一次性配对码并持久化绑定
  ctx.clearPairing();
  await ctx.bindUser(msg, now);

  await adapter.sendMessage(
    msg.chatId,
    zh
      ? '✅ 授权绑定成功！现在你可以直接发消息与 Halo 编程代理双向聊天。\n\n常用指令：`/status` 状态 · `/new` 新建对话 · `/stop` 停止生成 · `/sessions` 会话列表 · `/help` 帮助'
      : '✅ Paired successfully! You can now chat with Halo directly.\n\nCommands: `/status` · `/new` · `/stop` · `/sessions` · `/help`',
    msg.replyContext,
  );
}

export async function handleSlashCommand(
  ctx: ImSlashCommandContext,
  adapter: ImBotAdapter,
  msg: ImBotInboundMessage,
  text: string,
): Promise<boolean> {
  const zh = ctx.locale() === 'zh';
  const [rawCmd, ...rest] = text.split(/\s+/u);
  const cmd = (rawCmd ?? '').toLowerCase();
  const arg = rest.join(' ').trim();

  if (cmd === '/help') {
    await adapter.sendMessage(
      msg.chatId,
      zh
        ? [
            '**Halo IM 机器人指令**',
            '- 直接发送文本：向当前会话发消息（与 IDE / 手机端实时同步）',
            '- `/status`：查看当前智能体、模型、工作区与会话状态',
            '- `/new`：新建一段空白会话',
            '- `/stop`：立即停止当前正在生成的回复',
            '- `/sessions`：列出最近会话（带序号）',
            '- `/switch <序号或会话ID>`：切换到指定会话',
            '- 审批/提问出现时：直接回复 `允许`/`始终允许`/`拒绝` 或选项编号',
          ].join('\n')
        : [
            '**Halo IM Bot Commands**',
            '- Send any text: chat with the active Halo session (synced with IDE & Mobile)',
            '- `/status`: show active backend, model, workspace, and session status',
            '- `/new`: start a new session',
            '- `/stop`: interrupt the running turn',
            '- `/sessions`: list recent sessions',
            '- `/switch <index|id>`: switch to a session',
            '- When approval/question appears: reply `allow`/`always`/`reject` or option number',
          ].join('\n'),
      msg.replyContext,
    );
    return true;
  }

  if (cmd === '/status') {
    const snap = ctx.getSnapshot();
    const backend =
      snap?.backends.items.find((b) => b.id === snap.backends.active)?.name ?? snap?.backends.active ?? '-';
    const model = snap?.models.current?.model ?? '-';
    const workspace = snap?.backends.workspace ?? snap?.session.folder ?? '-';
    const sessionTitle = snap?.session.title || (zh ? '新对话' : 'New chat');
    const running = snap?.session.running ? (zh ? '运行中' : 'Running') : zh ? '空闲' : 'Idle';
    const pendingCount = snap?.interactions.length ?? 0;
    await adapter.sendMessage(
      msg.chatId,
      zh
        ? [
            '**Halo 当前状态**',
            `- 智能体：${backend}`,
            `- 模型：${model}`,
            `- 工作区：${workspace}`,
            `- 会话：${sessionTitle}`,
            `- 状态：${running}${pendingCount > 0 ? `（待处理交互 ${pendingCount} 项）` : ''}`,
          ].join('\n')
        : [
            '**Halo Status**',
            `- Agent: ${backend}`,
            `- Model: ${model}`,
            `- Workspace: ${workspace}`,
            `- Session: ${sessionTitle}`,
            `- State: ${running}${pendingCount > 0 ? ` (${pendingCount} pending interaction)` : ''}`,
          ].join('\n'),
      msg.replyContext,
    );
    return true;
  }

  if (cmd === '/new') {
    ctx.ensureBackendStarted();
    ctx.finalizeActiveReplySilently();
    ctx.dispatchMessage({ type: 'newSession', payload: {} });
    await adapter.sendMessage(
      msg.chatId,
      zh ? '✨ 已新建对话，请直接发送你的问题。' : '✨ Started a new session. Send your prompt anytime.',
      msg.replyContext,
    );
    return true;
  }

  if (cmd === '/stop') {
    ctx.dispatchMessage({ type: 'interrupt', payload: {} });
    await adapter.sendMessage(
      msg.chatId,
      zh ? '🛑 已发送停止生成指令。' : '🛑 Interrupt requested.',
      msg.replyContext,
    );
    return true;
  }

  if (cmd === '/sessions') {
    const snap = ctx.getSnapshot();
    const list = (snap?.sessions ?? []).slice(0, 10);
    if (list.length === 0) {
      await adapter.sendMessage(
        msg.chatId,
        zh ? '暂无历史会话。发送 `/new` 或直接发消息开始新对话。' : 'No recent sessions found.',
        msg.replyContext,
      );
      return true;
    }
    const currentId = snap?.session.id;
    const lines = [zh ? '**最近会话**（用 `/switch 序号` 切换）' : '**Recent Sessions** (use `/switch <n>`)'];
    list.forEach((s, idx) => {
      const mark = s.id === currentId ? (zh ? ' ← 当前' : ' ← active') : '';
      const run = s.running ? ' ⏳' : '';
      lines.push(`${idx + 1}. ${s.title}${run}${mark}`);
    });
    await adapter.sendMessage(msg.chatId, lines.join('\n'), msg.replyContext);
    return true;
  }

  if (cmd === '/switch') {
    if (!arg) {
      await adapter.sendMessage(
        msg.chatId,
        zh ? '用法：`/switch <序号或会话ID>`（可先发送 `/sessions` 查看列表）' : 'Usage: `/switch <index|sessionId>`',
        msg.replyContext,
      );
      return true;
    }
    const snap = ctx.getSnapshot();
    const list = snap?.sessions ?? [];
    let target = list.find((s) => s.id === arg);
    if (!target && /^\d+$/u.test(arg)) {
      const idx = Number(arg) - 1;
      target = list[idx];
    }
    if (!target) {
      await adapter.sendMessage(
        msg.chatId,
        zh ? `未找到对应会话：${arg}` : `Session not found: ${arg}`,
        msg.replyContext,
      );
      return true;
    }
    ctx.ensureBackendStarted();
    ctx.finalizeActiveReplySilently();
    ctx.dispatchMessage({ type: 'switchSession', payload: { sessionId: target.id } });
    await adapter.sendMessage(
      msg.chatId,
      zh ? `🔄 已切换到会话：**${target.title}**` : `🔄 Switched to session: **${target.title}**`,
      msg.replyContext,
    );
    return true;
  }

  // 其他未知 `/` 命令（可能是底层代理自带的斜杠命令如 /compact、/review），透传给代理处理
  return false;
}

export async function handleInteractionReply(
  ctx: Pick<ImSlashCommandContext, 'locale' | 'dispatchMessage'>,
  adapter: ImBotAdapter,
  msg: ImBotInboundMessage,
  interaction: PendingInteraction,
  text: string,
): Promise<void> {
  const zh = ctx.locale() === 'zh';
  const commandId = `im_${randomUUID()}`;

  if (interaction.kind === 'approval') {
    const decision = parseApprovalReply(text, Boolean(interaction.allowAlways));
    if (!decision) {
      await adapter.sendMessage(
        msg.chatId,
        zh
          ? `当前有待处理审批（${interaction.toolName}），请回复 \`允许\`（1）${interaction.allowAlways ? '、`始终允许`（2）' : ''} 或 \`拒绝\`（${interaction.allowAlways ? '3' : '2'}）。`
          : `Pending approval (${interaction.toolName}). Reply \`allow\` (1)${interaction.allowAlways ? ', `always` (2)' : ''}, or \`reject\` (${interaction.allowAlways ? '3' : '2'}).`,
        msg.replyContext,
      );
      return;
    }
    ctx.dispatchMessage({
      type: 'respondApproval',
      commandId,
      payload: { id: interaction.id, decision },
    });
    const label =
      decision === 'allow'
        ? zh
          ? '✅ 已允许本次操作，代理继续执行…'
          : '✅ Allowed once. Continuing…'
        : decision === 'allowAlways'
          ? zh
            ? '✅ 已始终允许此类操作，代理继续执行…'
            : '✅ Always allowed. Continuing…'
          : zh
            ? '🛑 已拒绝该操作。'
            : '🛑 Rejected.';
    await adapter.sendMessage(msg.chatId, label, msg.replyContext);
    return;
  }

  const payload = parseQuestionReply(interaction, text);
  ctx.dispatchMessage({
    type: 'answerQuestion',
    commandId,
    payload,
  });
  const label =
    'cancelled' in payload
      ? zh
        ? '已取消该提问。'
        : 'Question cancelled.'
      : zh
        ? '✅ 已提交回答，代理继续执行…'
        : '✅ Answer submitted. Continuing…';
  await adapter.sendMessage(msg.chatId, label, msg.replyContext);
}
