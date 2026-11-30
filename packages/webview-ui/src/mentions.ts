/**
 * `@路径` 引用的语法，与 dsh 的 `@deepseek-ai/dsh-file-reference/grammar` 保持一致：
 * `@path` 或 `@"带空格的 path"`；目录以 `/` 结尾；邮箱地址里的 `@` 不算。
 */
import type { FileCandidate } from '@harness-deck/shared';

export interface ActiveAtToken {
  /** 接受补全时要替换掉的整段（含 `@`）。 */
  readonly prefix: string;
  /** `@` 或 `@"` 后面的路径文本。 */
  readonly query: string;
  readonly quoted: boolean;
}

const MAX_AT_TOKEN_WINDOW = 512;
const MAX_SPLIT_MENTIONS_CHARS = 50_000;

/** 光标前正在输入的 `@` 引用（仅向后扫描有界窗口，避免超长单行文本导致正则卡顿）。 */
export function activeAtToken(beforeCursor: string): ActiveAtToken | undefined {
  if (!beforeCursor) return undefined;
  const start = Math.max(0, beforeCursor.length - MAX_AT_TOKEN_WINDOW);
  const tail = start > 0 ? beforeCursor.slice(start) : beforeCursor;
  if (!tail.includes('@')) return undefined;

  // 1. 带引号的路径：`@"path with spaces`
  const quotedIdx = tail.lastIndexOf('@"');
  if (quotedIdx >= 0) {
    const charBefore = quotedIdx > 0 ? tail[quotedIdx - 1] : start > 0 ? beforeCursor[start - 1] : undefined;
    const validLead = charBefore === undefined || /\s/u.test(charBefore);
    if (validLead) {
      const afterQuote = tail.slice(quotedIdx + 2);
      if (!afterQuote.includes('"') && !afterQuote.includes('\n')) {
        return { prefix: tail.slice(quotedIdx), query: afterQuote, quoted: true };
      }
    }
  }

  // 2. 普通无空格路径：`@src/foo.ts`
  let i = tail.length - 1;
  while (i >= 0 && !/\s/u.test(tail[i]!)) {
    i--;
  }
  const tokenStart = i + 1;
  if (tokenStart < tail.length && tail[tokenStart] === '@') {
    // 若窗口刚好切在无空白长词中间（start > 0 且 tokenStart === 0），需确认窗口前一个字符是空白
    if (tokenStart === 0 && start > 0 && !/\s/u.test(beforeCursor[start - 1]!)) {
      return undefined;
    }
    const prefix = tail.slice(tokenStart);
    return { prefix, query: prefix.slice(1), quoted: false };
  }
  return undefined;
}

/** 从完整文本和光标位置 O(1) 提取当前行 `@` 文件引用触发器（不切片整段大文本）。 */
export function extractFileTrigger(
  text: string,
  caret: number,
): { readonly token: ActiveAtToken; readonly start: number } | undefined {
  if (caret <= 0 || !text) return undefined;
  const clampedCaret = Math.min(caret, text.length);
  const windowStart = Math.max(0, clampedCaret - MAX_AT_TOKEN_WINDOW);
  const slice = text.slice(windowStart, clampedCaret);
  const lastNewline = slice.lastIndexOf('\n');
  const line = lastNewline >= 0 ? slice.slice(lastNewline + 1) : slice;
  // 若被窗口截断且窗口内没有换行，向 activeAtToken 提供前导 1 字符判断空白边界
  const needsLeadChar = lastNewline < 0 && windowStart > 0;
  const probe = needsLeadChar ? `${text[windowStart - 1]!}${line}` : line;
  const token = activeAtToken(probe);
  return token ? { token, start: clampedCaret - token.prefix.length } : undefined;
}

/** 选中的候选写成引用文本；路径里有引号或控制字符时返回 undefined（语法表示不了）。 */
export function formatFileMention(candidate: FileCandidate, preserveQuote: boolean): string | undefined {
  const path = candidate.kind === 'directory' ? `${candidate.path}/` : candidate.path;
  if (/[\u0000-\u001f\u007f-\u009f"]/u.test(path)) return undefined;
  const quoted = preserveQuote || /\s/u.test(path);
  if (!quoted) return `@${path}`;
  if (candidate.kind === 'directory') return `@"${path}`;
  return `@"${path}"`;
}

export type TextPart = { readonly kind: 'text'; readonly text: string } | { readonly kind: 'mention'; readonly text: string; readonly path: string };

/** 把消息正文切成普通文本和 `@` 引用，用于在气泡里显示成可点击的路径。 */
export function splitMentions(text: string): TextPart[] {
  if (!text || text.length > MAX_SPLIT_MENTIONS_CHARS || !text.includes('@')) {
    return text ? [{ kind: 'text', text }] : [];
  }
  const parts: TextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(/(^|\s)@(?:"([^"\n]+)"|([^\s"]+))/gu)) {
    const lead = match[1] ?? '';
    let raw = match[0].slice(lead.length);
    let path = match[2] ?? match[3] ?? '';
    if (match[3]) {
      // 句末的标点不属于路径
      const trimmed = path.replace(/[，。、；：！？,.;:!?)）\]】]+$/u, '');
      raw = raw.slice(0, raw.length - (path.length - trimmed.length));
      path = trimmed;
    }
    if (!path) continue;
    const start = (match.index ?? 0) + lead.length;
    if (start > last) parts.push({ kind: 'text', text: text.slice(last, start) });
    parts.push({ kind: 'mention', text: raw, path: path.replace(/\/$/u, '') });
    last = start + raw.length;
  }
  if (last < text.length) parts.push({ kind: 'text', text: text.slice(last) });
  return parts;
}
