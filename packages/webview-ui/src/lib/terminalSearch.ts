/**
 * 终端缓冲区零依赖搜索与选区引用格式化（参考 Kettu terminal-search.ts）：
 * - 直接遍历 xterm.js 逻辑行（自动合并 `isWrapped` 折行），支持大小写敏感与正则表达式；
 * - 命中数上限 1,500，返回精确定位到物理缓冲行与列的坐标，兼容 DOM/Canvas/WebGL 渲染器；
 * - 动态围栏反引号计算，确保终端输出包含 ` ``` ` 时也能安全引用到对话输入框。
 */

export interface TerminalSearchMatch {
  /** xterm buffer 物理行索引（0-based）。 */
  readonly row: number;
  /** 物理行内起始列（0-based）。 */
  readonly col: number;
  /** 匹配文本长度（字符数）。 */
  readonly length: number;
}

export interface TerminalSearchResult {
  readonly matches: readonly TerminalSearchMatch[];
  readonly invalidRegex?: boolean;
}

export interface SearchableBufferLine {
  readonly isWrapped?: boolean;
  translateToString(trimRight?: boolean): string;
}

export interface SearchableTerminalBuffer {
  readonly length: number;
  getLine(y: number): SearchableBufferLine | undefined;
}

const MAX_TERMINAL_MATCHES = 1_500;

function escapeRegexLiteral(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** 在 xterm 活动缓冲区中搜索匹配项（支持跨折行逻辑行匹配）。 */
export function searchTerminalBuffer(
  buffer: SearchableTerminalBuffer | undefined,
  query: string,
  options: { readonly caseSensitive?: boolean; readonly regex?: boolean } = {},
): TerminalSearchResult {
  if (!buffer || !query) return { matches: [] };

  let pattern: RegExp;
  try {
    const flags = options.caseSensitive ? 'gu' : 'giu';
    const source = options.regex ? query : escapeRegexLiteral(query);
    pattern = new RegExp(source, flags);
  } catch {
    return { matches: [], invalidRegex: true };
  }

  const matches: TerminalSearchMatch[] = [];
  const totalLines = buffer.length;
  let row = 0;

  while (row < totalLines && matches.length < MAX_TERMINAL_MATCHES) {
    // 合并折行（isWrapped === true 的连续物理行属于同一逻辑行）
    const segments: { readonly row: number; readonly text: string; readonly offset: number }[] = [];
    let logicalText = '';
    let cur = row;
    while (cur < totalLines) {
      const line = buffer.getLine(cur);
      if (!line) break;
      if (cur > row && !line.isWrapped) break;
      const nextLine = cur + 1 < totalLines ? buffer.getLine(cur + 1) : undefined;
      const trimRight = !(nextLine && nextLine.isWrapped);
      const text = line.translateToString(trimRight);
      segments.push({ row: cur, text, offset: logicalText.length });
      logicalText += text;
      cur += 1;
    }

    row = Math.max(row + 1, cur);
    if (!logicalText) continue;

    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(logicalText)) !== null) {
      const matchLen = m[0]?.length ?? 0;
      if (matchLen === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      const matchStart = m.index;
      // 将逻辑行偏移映射回对应物理行与列
      let seg = segments[0]!;
      for (let i = segments.length - 1; i >= 0; i -= 1) {
        if (segments[i]!.offset <= matchStart) {
          seg = segments[i]!;
          break;
        }
      }
      matches.push({
        row: seg.row,
        col: matchStart - seg.offset,
        length: matchLen,
      });
      if (matches.length >= MAX_TERMINAL_MATCHES) break;
    }
  }

  return { matches };
}

/** 根据正文中最长连续反引号数量计算安全的 Markdown 代码围栏长度（至少 3 个）。 */
export function computeMarkdownFence(content: string): string {
  let longest = 0;
  let run = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === '`') {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

/** 将终端选中输出格式化为发给智能体的 Markdown 引用块。 */
export function formatTerminalSelectionQuote(
  rawSelection: string,
  meta?: { readonly title?: string; readonly cwd?: string },
): string {
  const trimmed = rawSelection.replace(/\r\n/gu, '\n').trim();
  if (!trimmed) return '';
  const maxChars = 12_000;
  const clipped =
    trimmed.length > maxChars
      ? `${trimmed.slice(0, maxChars)}\n... (truncated ${trimmed.length - maxChars} chars)`
      : trimmed;
  const fence = computeMarkdownFence(clipped);
  const header = meta?.title
    ? `[Terminal: ${meta.title}${meta.cwd ? ` (${meta.cwd})` : ''}]`
    : '[Terminal output]';
  return `${header}\n${fence}text\n${clipped}\n${fence}\n`;
}
