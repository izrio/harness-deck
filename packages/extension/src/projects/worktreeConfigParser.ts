/**
 * 仓库级声明式 Worktree 配置解析器（零第三方依赖）：
 * - 按优先级发现并解析：`.halo/worktree.yaml` > `halo.yaml` > `orca.yaml`
 * - 支持 `.worktreeinclude`（`#` 注释、`!negation` 排除、`*` / `**` / `?` 安全相对路径 glob）
 * - 合并仓库级配置与本地 `harnessDeck.projects` 配置
 */
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type {
  RepoWorktreeConfigSummary,
  WorktreeDefaultTabSpec,
  WorktreeProjectConfig,
  WorktreeStartupPolicy,
} from '@harness-deck/shared';

export const REPO_WORKTREE_CONFIG_CANDIDATES = [
  '.halo/worktree.yaml',
  'halo.yaml',
  'orca.yaml',
] as const;

export type RepoWorktreeConfigFile = (typeof REPO_WORKTREE_CONFIG_CANDIDATES)[number];

export const WORKTREE_INCLUDE_FILE = '.worktreeinclude';

const MAX_INCLUDE_WALK_ENTRIES = 50_000;
const MAX_INCLUDE_WALK_DEPTH = 16;

interface ParsedLine {
  readonly lineNo: number;
  readonly indent: number;
  readonly raw: string;
  readonly trimmed: string;
}

/** 去除 YAML 行内注释（跳过单/双引号内部，并要求 `#` 位于行首或空白之后）。 */
function stripInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i++;
          continue;
        }
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/u.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw;
}

function unescapeDoubleQuoted(inner: string): string {
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== '\\' || i + 1 >= inner.length) {
      out += ch;
      continue;
    }
    const next = inner[++i]!;
    switch (next) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case '0':
        out += '\0';
        break;
      case '\\':
        out += '\\';
        break;
      case '"':
        out += '"';
        break;
      case '/':
        out += '/';
        break;
      case 'u': {
        const hex = inner.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/u.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else {
          out += '\\u';
        }
        break;
      }
      default:
        out += next;
        break;
    }
  }
  return out;
}

function findMatchingQuoteEnd(text: string, start: number, quote: '"' | "'"): number {
  let escaped = false;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === '"') {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') return i;
    } else if (ch === "'") {
      if (text[i + 1] === "'") {
        i++;
        continue;
      }
      return i;
    }
  }
  return -1;
}

function splitKeyValue(text: string, lineNo: number): { readonly key: string; readonly rest: string } | undefined {
  const trimmed = text.trimStart();
  if (!trimmed) return undefined;

  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const quote = trimmed[0];
    const endIdx = findMatchingQuoteEnd(trimmed, 0, quote);
    if (endIdx < 0) {
      throw new Error(`Unterminated quoted key on line ${lineNo}`);
    }
    const after = trimmed.slice(endIdx + 1);
    const match = /^\s*:(?:\s+(.*)|\s*)$/u.exec(after);
    if (!match) return undefined;
    const rawKey = trimmed.slice(1, endIdx);
    const key = quote === '"' ? unescapeDoubleQuoted(rawKey) : rawKey.replace(/''/gu, "'");
    return { key, rest: (match[1] ?? '').trim() };
  }

  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let flowDepth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (trimmed[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '[' || ch === '{') {
      flowDepth++;
      continue;
    }
    if ((ch === ']' || ch === '}') && flowDepth > 0) {
      flowDepth--;
      continue;
    }
    if (flowDepth === 0 && ch === ':' && (i + 1 === trimmed.length || /\s/u.test(trimmed[i + 1]!))) {
      const key = trimmed.slice(0, i).trim();
      if (!key) return undefined;
      return { key, rest: trimmed.slice(i + 1).trim() };
    }
  }
  return undefined;
}

function parseFlowValue(input: string, start: number, lineNo: number): { readonly value: unknown; readonly next: number } {
  let i = start;
  const skipWs = () => {
    while (i < input.length && /\s/u.test(input[i]!)) i++;
  };
  skipWs();
  if (i >= input.length) return { value: null, next: i };

  const ch = input[i]!;
  if (ch === '[') {
    i++;
    const items: unknown[] = [];
    skipWs();
    while (i < input.length && input[i] !== ']') {
      const elem = parseFlowValue(input, i, lineNo);
      items.push(elem.value);
      i = elem.next;
      skipWs();
      if (input[i] === ',') {
        i++;
        skipWs();
        continue;
      }
      if (i >= input.length) {
        throw new Error(`Unterminated flow sequence on line ${lineNo}`);
      }
      if (input[i] !== ']') {
        throw new Error(`Expected ',' or ']' in flow sequence on line ${lineNo}`);
      }
    }
    if (input[i] !== ']') {
      throw new Error(`Unterminated flow sequence on line ${lineNo}`);
    }
    return { value: items, next: i + 1 };
  }

  if (ch === '{') {
    i++;
    const obj: Record<string, unknown> = {};
    skipWs();
    while (i < input.length && input[i] !== '}') {
      let key: string;
      if (input[i] === '"' || input[i] === "'") {
        const quote = input[i] as '"' | "'";
        const end = findMatchingQuoteEnd(input, i, quote);
        if (end < 0) throw new Error(`Unterminated quoted key in flow map on line ${lineNo}`);
        const rawKey = input.slice(i + 1, end);
        key = quote === '"' ? unescapeDoubleQuoted(rawKey) : rawKey.replace(/''/gu, "'");
        i = end + 1;
      } else {
        const keyStart = i;
        while (i < input.length && input[i] !== ':' && input[i] !== '}' && input[i] !== ',') i++;
        key = input.slice(keyStart, i).trim();
      }
      skipWs();
      if (!key || input[i] !== ':') {
        throw new Error(`Expected ':' after key in flow map on line ${lineNo}`);
      }
      i++;
      const val = parseFlowValue(input, i, lineNo);
      obj[key] = val.value;
      i = val.next;
      skipWs();
      if (input[i] === ',') {
        i++;
        skipWs();
        continue;
      }
      if (i >= input.length) {
        throw new Error(`Unterminated flow map on line ${lineNo}`);
      }
      if (input[i] !== '}') {
        throw new Error(`Expected ',' or '}' in flow map on line ${lineNo}`);
      }
    }
    if (input[i] !== '}') {
      throw new Error(`Unterminated flow map on line ${lineNo}`);
    }
    return { value: obj, next: i + 1 };
  }

  if (ch === '"' || ch === "'") {
    const quote = ch;
    const end = findMatchingQuoteEnd(input, i, quote);
    if (end < 0) throw new Error(`Unterminated quoted string on line ${lineNo}`);
    const raw = input.slice(i + 1, end);
    return {
      value: quote === '"' ? unescapeDoubleQuoted(raw) : raw.replace(/''/gu, "'"),
      next: end + 1,
    };
  }

  const tokenStart = i;
  while (i < input.length && input[i] !== ',' && input[i] !== ']' && input[i] !== '}') {
    i++;
  }
  const token = input.slice(tokenStart, i).trim();
  return { value: parsePlainScalar(token), next: i };
}

function parsePlainScalar(raw: string): unknown {
  const value = raw.trim();
  if (value === '' || value === 'null' || value === 'Null' || value === 'NULL' || value === '~') {
    return null;
  }
  if (value === 'true' || value === 'True' || value === 'TRUE') return true;
  if (value === 'false' || value === 'False' || value === 'FALSE') return false;
  if (/^[+-]?(?:0|[1-9][0-9]*)$/u.test(value)) {
    const num = Number(value);
    if (Number.isSafeInteger(num)) return num;
  }
  if (/^[+-]?(?:\d+\.\d*|\.\d+|\d+(?:[eE][+-]?\d+)|(?:\d+\.\d*|\.\d+)[eE][+-]?\d+)$/u.test(value)) {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  return value;
}

function parseInlineValue(raw: string, lineNo: number): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed[0] === '[' || trimmed[0] === '{') {
    const parsed = parseFlowValue(trimmed, 0, lineNo);
    if (trimmed.slice(parsed.next).trim() !== '') {
      throw new Error(`Unexpected trailing tokens on line ${lineNo}`);
    }
    return parsed.value;
  }
  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const quote = trimmed[0];
    const end = findMatchingQuoteEnd(trimmed, 0, quote);
    if (end < 0) throw new Error(`Unterminated quoted string on line ${lineNo}`);
    if (trimmed.slice(end + 1).trim() !== '') {
      throw new Error(`Unexpected trailing tokens after quoted string on line ${lineNo}`);
    }
    const inner = trimmed.slice(1, end);
    return quote === '"' ? unescapeDoubleQuoted(inner) : inner.replace(/''/gu, "'");
  }
  return parsePlainScalar(trimmed);
}

function isBlockScalarHeader(raw: string): { readonly style: '|' | '>'; readonly chomp: 'clip' | 'strip' | 'keep'; readonly indentOffset?: number } | undefined {
  const match = /^([|>])([+-]?)([1-9]?)$/u.exec(raw.trim());
  if (!match) return undefined;
  const style = match[1] as '|' | '>';
  const chomp = match[2] === '-' ? 'strip' : match[2] === '+' ? 'keep' : 'clip';
  const indentOffset = match[3] ? Number(match[3]) : undefined;
  return { style, chomp, ...(indentOffset !== undefined ? { indentOffset } : {}) };
}

function countLeadingSpaces(line: string, lineNo: number): number {
  let count = 0;
  for (const ch of line) {
    if (ch === ' ') count++;
    else if (ch === '\t') {
      throw new Error(`Tab indentation is not supported in YAML on line ${lineNo}`);
    } else break;
  }
  return count;
}

/**
 * 零依赖 YAML 1.2 子集解析器。
 * 支持：注释 `#`、单/双引号字符串、布尔/数字/null、块序列、流式数组/对象、嵌套映射、多行 `|` / `>` 标量。
 */
export function parseSimpleYaml(source: string): unknown {
  const normalized = source.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
  const rawLines = normalized.split('\n');

  const parsedLines: ParsedLine[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]!;
    const trimmedAll = rawLine.trim();
    if (!trimmedAll || trimmedAll === '---' || trimmedAll === '...') continue;
    if (trimmedAll.startsWith('#')) continue;
    const indent = countLeadingSpaces(rawLine, i + 1);
    const withoutComment = stripInlineComment(rawLine);
    const trimmed = withoutComment.trim();
    if (!trimmed) continue;
    parsedLines.push({ lineNo: i + 1, indent, raw: rawLine, trimmed });
  }

  if (parsedLines.length === 0) return {};

  const parseBlockScalar = (
    headerLineNo: number,
    parentIndent: number,
    header: { readonly style: '|' | '>'; readonly chomp: 'clip' | 'strip' | 'keep'; readonly indentOffset?: number },
    nextLineIdx: number,
  ): { readonly value: string; readonly nextIdx: number } => {
    const firstRawIdx = headerLineNo; // 0-based index of the line immediately after header line
    let contentIndent = header.indentOffset !== undefined ? parentIndent + header.indentOffset : -1;
    const collected: string[] = [];
    let rawIdx = firstRawIdx;

    while (rawIdx < rawLines.length) {
      const line = rawLines[rawIdx]!;
      if (line.trim() === '') {
        collected.push('');
        rawIdx++;
        continue;
      }
      const leading = countLeadingSpaces(line, rawIdx + 1);
      if (contentIndent < 0) {
        if (leading <= parentIndent) break;
        contentIndent = leading;
      } else if (leading < contentIndent) {
        break;
      }
      collected.push(line.slice(contentIndent));
      rawIdx++;
    }

    // 去除末尾因块结束而产生的空行（依据 chomp 处理）
    let trailingEmpty = 0;
    while (collected.length > 0 && collected[collected.length - 1] === '') {
      collected.pop();
      trailingEmpty++;
    }

    let text: string;
    if (header.style === '|') {
      text = collected.join('\n');
    } else {
      const out: string[] = [];
      let prevBlank = false;
      for (let i = 0; i < collected.length; i++) {
        const line = collected[i]!;
        if (line === '') {
          out.push('\n');
          prevBlank = true;
        } else {
          if (out.length > 0 && !prevBlank) {
            out.push(' ');
          }
          out.push(line);
          prevBlank = false;
        }
      }
      text = out.join('');
    }

    if (collected.length > 0) {
      if (header.chomp === 'clip') {
        text += '\n';
      } else if (header.chomp === 'keep') {
        text += '\n' + '\n'.repeat(trailingEmpty);
      }
    } else if (header.chomp === 'keep' && trailingEmpty > 0) {
      text = '\n'.repeat(trailingEmpty);
    }

    let idx = nextLineIdx;
    while (idx < parsedLines.length && parsedLines[idx]!.lineNo <= rawIdx) {
      idx++;
    }
    return { value: text, nextIdx: idx };
  };

  const parseNode = (idx: number, minIndent: number): { readonly value: unknown; readonly nextIdx: number } => {
    const line = parsedLines[idx];
    if (!line || line.indent < minIndent) return { value: null, nextIdx: idx };
    if (line.trimmed === '-' || line.trimmed.startsWith('- ')) {
      return parseSequence(idx, line.indent);
    }
    if (splitKeyValue(line.trimmed, line.lineNo)) {
      return parseMapping(idx, line.indent);
    }
    const blockHeader = isBlockScalarHeader(line.trimmed);
    if (blockHeader) {
      return parseBlockScalar(line.lineNo, line.indent, blockHeader, idx + 1);
    }
    return { value: parseInlineValue(line.trimmed, line.lineNo), nextIdx: idx + 1 };
  };

  const parseSequence = (startIdx: number, seqIndent: number): { readonly value: unknown[]; readonly nextIdx: number } => {
    const items: unknown[] = [];
    let idx = startIdx;

    while (idx < parsedLines.length) {
      const line = parsedLines[idx]!;
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent) {
        throw new Error(`Unexpected indentation on line ${line.lineNo}`);
      }
      if (!(line.trimmed === '-' || line.trimmed.startsWith('- '))) break;

      const afterDash = line.trimmed === '-' ? '' : line.trimmed.slice(2);
      const afterDashTrimmed = afterDash.trim();

      if (!afterDashTrimmed) {
        const nextLine = parsedLines[idx + 1];
        if (!nextLine || nextLine.indent <= seqIndent) {
          items.push(null);
          idx++;
        } else {
          const child = parseNode(idx + 1, nextLine.indent);
          items.push(child.value);
          idx = child.nextIdx;
        }
        continue;
      }

      const blockHeader = isBlockScalarHeader(afterDashTrimmed);
      if (blockHeader) {
        const scalar = parseBlockScalar(line.lineNo, seqIndent, blockHeader, idx + 1);
        items.push(scalar.value);
        idx = scalar.nextIdx;
        continue;
      }

      const kv = splitKeyValue(afterDashTrimmed, line.lineNo);
      if (kv) {
        const entryIndent = seqIndent + 2;
        const map: Record<string, unknown> = {};
        const valHeader = isBlockScalarHeader(kv.rest);
        if (valHeader) {
          const scalar = parseBlockScalar(line.lineNo, entryIndent, valHeader, idx + 1);
          map[kv.key] = scalar.value;
          idx = scalar.nextIdx;
        } else if (kv.rest !== '') {
          map[kv.key] = parseInlineValue(kv.rest, line.lineNo);
          idx++;
        } else {
          const nextLine = parsedLines[idx + 1];
          if (!nextLine || nextLine.indent < entryIndent) {
            map[kv.key] = null;
            idx++;
          } else if (nextLine.indent === entryIndent) {
            if (nextLine.trimmed === '-' || nextLine.trimmed.startsWith('- ')) {
              const child = parseSequence(idx + 1, nextLine.indent);
              map[kv.key] = child.value;
              idx = child.nextIdx;
            } else {
              map[kv.key] = null;
              idx++;
            }
          } else {
            const child = parseNode(idx + 1, nextLine.indent);
            map[kv.key] = child.value;
            idx = child.nextIdx;
          }
        }
        // 读取同级后续键值对
        if (idx < parsedLines.length && parsedLines[idx]!.indent >= entryIndent && splitKeyValue(parsedLines[idx]!.trimmed, parsedLines[idx]!.lineNo)) {
          const more = parseMapping(idx, parsedLines[idx]!.indent);
          Object.assign(map, more.value);
          idx = more.nextIdx;
        }
        items.push(map);
        continue;
      }

      items.push(parseInlineValue(afterDashTrimmed, line.lineNo));
      idx++;
    }

    return { value: items, nextIdx: idx };
  };

  const parseMapping = (startIdx: number, mapIndent: number): { readonly value: Record<string, unknown>; readonly nextIdx: number } => {
    const map: Record<string, unknown> = {};
    let idx = startIdx;

    while (idx < parsedLines.length) {
      const line = parsedLines[idx]!;
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) {
        throw new Error(`Unexpected indentation on line ${line.lineNo}`);
      }
      if (line.trimmed === '-' || line.trimmed.startsWith('- ')) break;

      const kv = splitKeyValue(line.trimmed, line.lineNo);
      if (!kv) {
        throw new Error(`Expected 'key: value' mapping entry on line ${line.lineNo}`);
      }

      const blockHeader = isBlockScalarHeader(kv.rest);
      if (blockHeader) {
        const scalar = parseBlockScalar(line.lineNo, mapIndent, blockHeader, idx + 1);
        map[kv.key] = scalar.value;
        idx = scalar.nextIdx;
        continue;
      }

      if (kv.rest !== '') {
        map[kv.key] = parseInlineValue(kv.rest, line.lineNo);
        idx++;
        continue;
      }

      const nextLine = parsedLines[idx + 1];
      if (!nextLine || nextLine.indent < mapIndent) {
        map[kv.key] = null;
        idx++;
        continue;
      }
      if (nextLine.indent === mapIndent) {
        // YAML 允许块序列与父键同缩进
        if (nextLine.trimmed === '-' || nextLine.trimmed.startsWith('- ')) {
          const child = parseSequence(idx + 1, nextLine.indent);
          map[kv.key] = child.value;
          idx = child.nextIdx;
        } else {
          map[kv.key] = null;
          idx++;
        }
        continue;
      }

      const child = parseNode(idx + 1, nextLine.indent);
      map[kv.key] = child.value;
      idx = child.nextIdx;
    }

    return { value: map, nextIdx: idx };
  };

  const first = parsedLines[0]!;
  const root = parseNode(0, first.indent);
  if (root.nextIdx < parsedLines.length) {
    throw new Error(`Unexpected content on line ${parsedLines[root.nextIdx]!.lineNo}`);
  }
  return root.value;
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function toStringList(value: unknown, allowSingleString = false): string[] {
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed) items.push(trimmed);
      }
    }
    return dedupeStrings(items);
  }
  if (allowSingleString && typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  return [];
}

function normalizeStartupPolicy(value: unknown): WorktreeStartupPolicy | undefined {
  if (value === 'wait-for-setup' || value === 'parallel') return value;
  return undefined;
}

function normalizePortOffsetStep(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 1) {
    return value;
  }
  return undefined;
}

export function normalizeDefaultTabs(value: unknown): WorktreeDefaultTabSpec[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: WorktreeDefaultTabSpec[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const kind = rec.kind;
    if (kind !== 'terminal' && kind !== 'browser' && kind !== 'chat') continue;
    const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : undefined;
    const command = typeof rec.command === 'string' && rec.command.trim() ? rec.command.trim() : undefined;
    const url = typeof rec.url === 'string' && rec.url.trim() ? rec.url.trim() : undefined;
    out.push({
      kind,
      ...(title ? { title } : {}),
      ...(command ? { command } : {}),
      ...(url ? { url } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 将解析后的 YAML 对象归一化为 WorktreeProjectConfig（兼容 Halo 与 Orca 键名）。 */
export function normalizeWorktreeConfigObject(raw: unknown): WorktreeProjectConfig {
  if (!isRecord(raw)) {
    throw new Error('Worktree config root must be a YAML mapping');
  }
  const scripts = isRecord(raw.scripts) ? raw.scripts : undefined;

  const copyFiles = dedupeStrings([
    ...toStringList(raw.copyFiles, true),
    ...toStringList(raw.copy_files, true),
  ]);

  const setupCommands = dedupeStrings([
    ...toStringList(raw.setupCommands, true),
    ...toStringList(raw.setup_commands, true),
    ...toStringList(raw.setupScript, true),
    ...toStringList(raw.setup_script, true),
    ...(scripts ? toStringList(scripts.setup, true) : []),
    ...(scripts ? toStringList(scripts.setup_script, true) : []),
    ...(scripts ? toStringList(scripts.setupCommands, true) : []),
  ]);

  const verifyCommands = dedupeStrings([
    ...toStringList(raw.verifyCommands, true),
    ...toStringList(raw.verify_commands, true),
    ...toStringList(raw.verifyScript, true),
    ...toStringList(raw.verify_script, true),
    ...(scripts ? toStringList(scripts.verify, true) : []),
    ...(scripts ? toStringList(scripts.verify_script, true) : []),
    ...(scripts ? toStringList(scripts.verifyCommands, true) : []),
  ]);

  const archiveCommands = dedupeStrings([
    ...toStringList(raw.archiveCommands, true),
    ...toStringList(raw.archive_commands, true),
    ...toStringList(raw.archiveScript, true),
    ...toStringList(raw.archive_script, true),
    ...(scripts ? toStringList(scripts.archive, true) : []),
    ...(scripts ? toStringList(scripts.archive_script, true) : []),
    ...(scripts ? toStringList(scripts.archiveCommands, true) : []),
  ]);

  const setupAgentStartupPolicy = normalizeStartupPolicy(
    raw.setupAgentStartupPolicy ?? raw.setup_agent_startup_policy,
  );
  const portOffsetStep = normalizePortOffsetStep(raw.portOffsetStep ?? raw.port_offset_step);
  const defaultTabs = normalizeDefaultTabs(raw.defaultTabs ?? raw.default_tabs);

  return {
    copyFiles,
    setupCommands,
    verifyCommands,
    ...(archiveCommands.length > 0 ? { archiveCommands } : {}),
    ...(setupAgentStartupPolicy ? { setupAgentStartupPolicy } : {}),
    ...(defaultTabs ? { defaultTabs } : {}),
    ...(portOffsetStep !== undefined ? { portOffsetStep } : {}),
  };
}

interface IncludeRule {
  readonly negated: boolean;
  readonly pattern: string;
  readonly anchored: boolean;
  readonly dirOnly: boolean;
  readonly hasGlob: boolean;
  readonly regex: RegExp;
}

function globPatternToRegex(pattern: string, anchored: boolean): RegExp {
  let regexStr = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += '[^/]*';
        i++;
      }
      continue;
    }
    if (ch === '?') {
      regexStr += '[^/]';
      i++;
      continue;
    }
    if (/[.+^${}()|[\]\\]/u.test(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
    i++;
  }
  return anchored ? new RegExp(`^${regexStr}$`, 'u') : new RegExp(`^(?:.*/)?${regexStr}$`, 'u');
}

function isSafeRelativePattern(pattern: string): boolean {
  if (!pattern || isAbsolute(pattern) || pattern.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/u.test(pattern)) return false;
  const parts = pattern.split('/');
  return parts.every((seg) => seg !== '..');
}

function parseIncludeRules(content: string): IncludeRule[] {
  const rules: IncludeRule[] = [];
  for (const rawLine of content.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('\\#')) line = line.slice(1);
    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1).trim();
    } else if (line.startsWith('\\!')) {
      line = line.slice(1);
    }
    if (!line) continue;

    line = line.replace(/\\/gu, '/');
    let anchored = false;
    if (line.startsWith('/')) {
      anchored = true;
      line = line.slice(1);
    }
    if (line.startsWith('./')) {
      anchored = true;
      line = line.slice(2);
    }
    let dirOnly = false;
    if (line.endsWith('/')) {
      dirOnly = true;
      line = line.replace(/\/+$/u, '');
    }
    if (!line || !isSafeRelativePattern(line)) continue;
    if (line.includes('/')) anchored = true;

    const hasGlob = /[*?]/u.test(line);
    rules.push({
      negated,
      pattern: line,
      anchored,
      dirOnly,
      hasGlob,
      regex: globPatternToRegex(line, anchored),
    });
  }
  return rules;
}

function isInsideOrEqual(root: string, target: string): boolean {
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const normTarget = process.platform === 'win32' ? target.toLowerCase() : target;
  if (normRoot === normTarget) return true;
  const rel = relative(normRoot, normTarget);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function evaluateIncludeRules(rules: readonly IncludeRule[], relPosix: string, isDir: boolean): boolean {
  let matched = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.regex.test(relPosix)) {
      matched = !rule.negated;
    }
  }
  return matched;
}

/** 读取并安全展开仓库根目录的 `.worktreeinclude`。 */
export async function loadWorktreeIncludePatterns(repoPath: string): Promise<{
  readonly exists: boolean;
  readonly files: readonly string[];
}> {
  const root = resolve(repoPath);
  const includePath = join(root, WORKTREE_INCLUDE_FILE);
  let content: string;
  try {
    content = await readFile(includePath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { exists: false, files: [] };
    }
    throw err;
  }

  const rules = parseIncludeRules(content);
  if (rules.length === 0) return { exists: true, files: [] };

  const realRoot = await realpath(root).catch(() => root);
  const needsWalk = rules.some((r) => r.hasGlob || r.negated || !r.anchored);

  if (!needsWalk) {
    const out: string[] = [];
    for (const rule of rules) {
      if (rule.negated) continue;
      const fullPath = resolve(root, rule.pattern);
      if (!isInsideOrEqual(root, fullPath) || fullPath === root) continue;
      try {
        const st = await lstat(fullPath);
        if (st.isSymbolicLink()) {
          const realTarget = await realpath(fullPath);
          if (!isInsideOrEqual(realRoot, realTarget)) continue;
        }
        out.push(rule.pattern);
      } catch {
        // 仅展开实际存在的路径
      }
    }
    return { exists: true, files: dedupeStrings(out) };
  }

  const includeNodeModules = rules.some((r) => r.pattern.split('/').includes('node_modules'));
  const matched: string[] = [];
  let visited = 0;

  const walk = async (dirPath: string, depth: number): Promise<void> => {
    if (depth > MAX_INCLUDE_WALK_DEPTH || visited >= MAX_INCLUDE_WALK_ENTRIES) return;
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= MAX_INCLUDE_WALK_ENTRIES) return;
      visited++;
      if (entry.name === '.git') continue;
      if (entry.name === 'node_modules' && !includeNodeModules) continue;

      const abs = join(dirPath, entry.name);
      const relPosix = relative(root, abs).replace(/\\/gu, '/');
      if (!relPosix || relPosix.startsWith('..')) continue;

      if (entry.isSymbolicLink()) {
        try {
          const realTarget = await realpath(abs);
          if (!isInsideOrEqual(realRoot, realTarget)) continue;
          const targetStat = await lstat(realTarget);
          if (evaluateIncludeRules(rules, relPosix, targetStat.isDirectory())) {
            matched.push(relPosix);
          }
        } catch {
          continue;
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (evaluateIncludeRules(rules, relPosix, true)) {
          matched.push(relPosix);
          continue;
        }
        await walk(abs, depth + 1);
      } else if (evaluateIncludeRules(rules, relPosix, false)) {
        matched.push(relPosix);
      }
    }
  };

  await walk(root, 0);
  matched.sort((a, b) => a.localeCompare(b));
  return { exists: true, files: dedupeStrings(matched) };
}

/**
 * 发现并加载仓库级声明式 Worktree 配置：
 * 优先级 `.halo/worktree.yaml` > `halo.yaml` > `orca.yaml`，并附加 `.worktreeinclude` 展开结果。
 */
export async function loadRepoWorktreeConfig(repoPath: string): Promise<RepoWorktreeConfigSummary | undefined> {
  const root = resolve(repoPath);
  let sourceFile: RepoWorktreeConfigFile | undefined;
  let yamlContent: string | undefined;

  for (const candidate of REPO_WORKTREE_CONFIG_CANDIDATES) {
    try {
      yamlContent = await readFile(join(root, candidate), 'utf8');
      sourceFile = candidate;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      sourceFile = candidate;
      const includeRes = await loadWorktreeIncludePatterns(root).catch(() => ({ exists: false, files: [] as const }));
      return {
        sourceFile,
        ...(includeRes.exists ? { hasWorktreeInclude: true } : {}),
        config: {
          copyFiles: [...includeRes.files],
          setupCommands: [],
          verifyCommands: [],
        },
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  let includeExists = false;
  let includeFiles: readonly string[] = [];
  let includeError: string | undefined;
  try {
    const includeRes = await loadWorktreeIncludePatterns(root);
    includeExists = includeRes.exists;
    includeFiles = includeRes.files;
  } catch (err) {
    includeExists = true;
    includeError = err instanceof Error ? err.message : String(err);
  }

  if (!sourceFile && !includeExists) return undefined;

  if (!sourceFile || yamlContent === undefined) {
    return {
      hasWorktreeInclude: true,
      config: {
        copyFiles: [...includeFiles],
        setupCommands: [],
        verifyCommands: [],
      },
      ...(includeError ? { error: includeError } : {}),
    };
  }

  try {
    const parsed = parseSimpleYaml(yamlContent);
    const normalized = normalizeWorktreeConfigObject(parsed);
    const mergedCopyFiles = dedupeStrings([...normalized.copyFiles, ...includeFiles]);
    return {
      sourceFile,
      ...(includeExists ? { hasWorktreeInclude: true } : {}),
      config: {
        ...normalized,
        copyFiles: mergedCopyFiles,
      },
      ...(includeError ? { error: includeError } : {}),
    };
  } catch (err) {
    return {
      sourceFile,
      ...(includeExists ? { hasWorktreeInclude: true } : {}),
      config: {
        copyFiles: [...includeFiles],
        setupCommands: [],
        verifyCommands: [],
      },
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 合并仓库级配置与本地 `harnessDeck.projects` 配置：
 * - 列表字段（copyFiles / setupCommands / verifyCommands / archiveCommands）：repo 在前、local 在后并去重
 * - 标量/覆盖字段（setupAgentStartupPolicy / portOffsetStep / defaultTabs）：local 非空时覆盖 repo
 */
export function mergeWorktreeConfigs(
  repo?: WorktreeProjectConfig,
  local?: WorktreeProjectConfig,
): WorktreeProjectConfig {
  const copyFiles = dedupeStrings([...(repo?.copyFiles ?? []), ...(local?.copyFiles ?? [])]);
  const setupCommands = dedupeStrings([...(repo?.setupCommands ?? []), ...(local?.setupCommands ?? [])]);
  const verifyCommands = dedupeStrings([...(repo?.verifyCommands ?? []), ...(local?.verifyCommands ?? [])]);
  const archiveCommands = dedupeStrings([...(repo?.archiveCommands ?? []), ...(local?.archiveCommands ?? [])]);

  const setupAgentStartupPolicy = local?.setupAgentStartupPolicy ?? repo?.setupAgentStartupPolicy;
  const portOffsetStep = local?.portOffsetStep ?? repo?.portOffsetStep;
  const defaultTabs =
    local?.defaultTabs && local.defaultTabs.length > 0
      ? local.defaultTabs
      : repo?.defaultTabs && repo.defaultTabs.length > 0
        ? repo.defaultTabs
        : undefined;

  return {
    copyFiles,
    setupCommands,
    verifyCommands,
    ...(archiveCommands.length > 0 ? { archiveCommands } : {}),
    ...(setupAgentStartupPolicy ? { setupAgentStartupPolicy } : {}),
    ...(defaultTabs ? { defaultTabs } : {}),
    ...(portOffsetStep !== undefined ? { portOffsetStep } : {}),
  };
}
