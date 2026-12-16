/**
 * IM 机器人交互编解码器：将审批与提问卡片格式化为 Markdown，并将 IM 用户的文本回复解析回宿主指令。
 */
import type { PendingInteraction, WebviewToHost } from '@harness-deck/shared';

/** 格式化审批或提问卡片为清晰的 Markdown 文本。 */
export function formatInteractionForIm(interaction: PendingInteraction, locale: 'zh' | 'en'): string {
  if (interaction.kind === 'approval') {
    const lines: string[] = [];
    lines.push(
      locale === 'zh'
        ? `⚠️ **需要审批：${interaction.toolName}**`
        : `⚠️ **Approval Required: ${interaction.toolName}**`,
    );
    if (interaction.reason) lines.push(interaction.reason);
    if (interaction.subject) {
      lines.push(`> \`${interaction.subject.slice(0, 400)}\``);
    }
    if (interaction.dirtyFiles.length > 0) {
      lines.push(
        locale === 'zh'
          ? `未保存文件：${interaction.dirtyFiles.join(', ')}`
          : `Unsaved files: ${interaction.dirtyFiles.join(', ')}`,
      );
    }
    lines.push('');
    if (locale === 'zh') {
      lines.push('请直接回复：');
      lines.push('- `1` 或 `允许` — 允许本次');
      if (interaction.allowAlways) {
        lines.push(`- \`2\` 或 \`始终允许\` — ${interaction.allowAlways}`);
        lines.push('- `3` 或 `拒绝` — 拒绝执行');
      } else {
        lines.push('- `2` 或 `拒绝` — 拒绝执行');
      }
    } else {
      lines.push('Reply directly:');
      lines.push('- `1` or `allow` — Allow once');
      if (interaction.allowAlways) {
        lines.push(`- \`2\` or \`always\` — ${interaction.allowAlways}`);
        lines.push('- `3` or `reject` — Reject');
      } else {
        lines.push('- `2` or `reject` — Reject');
      }
    }
    return lines.join('\n');
  }

  const lines: string[] = [];
  lines.push(locale === 'zh' ? '❓ **代理提问**' : '❓ **Agent Question**');
  interaction.questions.forEach((q, qIdx) => {
    const prefix = interaction.questions.length > 1 ? `${qIdx + 1}. ` : '';
    const title = q.header ? `[${q.header}] ${q.question}` : q.question;
    lines.push(`${prefix}**${title}**`);
    if (q.detail) {
      const clipped = q.detail.length > 800 ? `${q.detail.slice(0, 800)}\n…` : q.detail;
      lines.push(clipped);
    }
    q.options.forEach((opt, optIdx) => {
      lines.push(`${optIdx + 1}. ${opt.label}${opt.description ? ` — ${opt.description}` : ''}`);
    });
    if (qIdx < interaction.questions.length - 1) lines.push('');
  });
  lines.push('');
  if (locale === 'zh') {
    const hasMulti = interaction.questions.some((q) => q.multiSelect);
    lines.push(
      hasMulti
        ? '请回复选项编号（单选如 `1`，多选如 `1,2`）或直接输入自定义回答；回复 `取消` 可取消。'
        : '请回复选项编号（如 `1`）或直接输入自定义回答；回复 `取消` 可取消。',
    );
  } else {
    lines.push('Reply with option number(s) (e.g. `1` or `1,2`) or custom text, or `cancel` to dismiss.');
  }
  return lines.join('\n');
}

/** 解析用户对审批请求的文本回复。 */
export function parseApprovalReply(
  text: string,
  hasAllowAlways: boolean,
): 'allow' | 'allowAlways' | 'reject' | undefined {
  const normalized = text.trim().toLowerCase();
  if (!normalized) return undefined;
  if (
    normalized === '1' ||
    normalized === 'y' ||
    normalized === 'yes' ||
    normalized === 'ok' ||
    normalized === 'allow' ||
    normalized === '允许' ||
    normalized === '同意' ||
    normalized === '批准' ||
    normalized === '通过' ||
    normalized === '允许本次'
  ) {
    return 'allow';
  }
  if (
    hasAllowAlways &&
    (normalized === '2' ||
      normalized === 'a' ||
      normalized === 'always' ||
      normalized === 'allow always' ||
      normalized === '始终允许' ||
      normalized === '总是允许' ||
      normalized === '永远允许')
  ) {
    return 'allowAlways';
  }
  if (
    normalized === (hasAllowAlways ? '3' : '2') ||
    normalized === 'n' ||
    normalized === 'no' ||
    normalized === 'reject' ||
    normalized === 'deny' ||
    normalized === 'cancel' ||
    normalized === '拒绝' ||
    normalized === '不同意' ||
    normalized === '取消'
  ) {
    return 'reject';
  }
  return undefined;
}

/** 解析用户对提问卡片的文本回复。 */
export function parseQuestionReply(
  interaction: Extract<PendingInteraction, { readonly kind: 'question' }>,
  text: string,
): Extract<WebviewToHost, { type: 'answerQuestion' }>['payload'] {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  if (lower === '取消' || lower === 'cancel') {
    return { id: interaction.id, cancelled: true };
  }

  const parseSingle = (
    q: (typeof interaction.questions)[number],
    part: string,
  ): { readonly id: string; readonly selected: string[]; readonly custom?: string } => {
    const clean = part.trim();
    if (!clean) {
      const fallback = q.options[0]?.label;
      return { id: q.id, selected: fallback ? [fallback] : [] };
    }
    // 尝试解析编号列表（如 "1"、"1,2"、"1 3"、"1、2"）
    const tokens = clean.split(/[\s,，、]+/u).filter(Boolean);
    if (tokens.length > 0 && tokens.every((tok) => /^\d+$/u.test(tok))) {
      const picked: string[] = [];
      for (const tok of tokens) {
        const idx = Number(tok) - 1;
        const opt = q.options[idx];
        if (opt && !picked.includes(opt.label)) {
          picked.push(opt.label);
        }
      }
      if (picked.length > 0) {
        return {
          id: q.id,
          selected: q.multiSelect ? picked : [picked[0]!],
        };
      }
    }
    // 精确匹配选项文本
    const exact = q.options.find((o) => o.label.toLowerCase() === clean.toLowerCase());
    if (exact) {
      return { id: q.id, selected: [exact.label] };
    }
    return { id: q.id, selected: [], custom: clean };
  };

  if (interaction.questions.length === 1) {
    return {
      id: interaction.id,
      answers: [parseSingle(interaction.questions[0]!, trimmed)],
    };
  }

  const parts = trimmed
    .split(/\r?\n|[;；]/u)
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    id: interaction.id,
    answers: interaction.questions.map((q, idx) => parseSingle(q, parts[idx] ?? '')),
  };
}
