/**
 * 安全的原子配置文件写入器与保注释外科手术式 JSONC / TOML 键值编辑器。
 *
 * - `writeFileAtomicWithBackup`：通过独占 `.lock` 锁（支持过期锁自动回收）、可选 `.bak` 备份、
 *   同目录临时文件 + `fsync` + 原子 `rename` 避免并发写坏或半写配置文件。
 * - `surgicalUpdateJsonc`：基于词法/偏移量扫描，仅替换目标键的值跨度或在目标对象末尾按原缩进插入，
 *   完整保留 `//` 行注释、`/* *\/` 块注释、缩进、键顺序与字符串内特殊字符。
 * - `surgicalUpdateToml`：按行与词法状态扫描，原地更新或按节插入 TOML 键值，
 *   完整保留 `#` 注释、行内注释、空行、缩进与节顺序。
 */
import { randomBytes } from 'node:crypto';
import { chmod, copyFile, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export interface WriteFileAtomicOptions {
  /** 目标文件权限模式（如 `0o600`）；未指定时保留已有文件权限。 */
  readonly mode?: number;
  /** 目标文件已存在时是否先创建 `<filePath>.bak` 备份（默认 `true`）。 */
  readonly createBackup?: boolean;
  /** 锁文件判定为过期（可安全清理）的毫秒阈值（默认 `15_000`）。 */
  readonly lockStaleMs?: number;
}

export interface WriteFileAtomicResult {
  readonly backupPath?: string;
}

const DEFAULT_LOCK_STALE_MS = 15_000;
const MAX_LOCK_ATTEMPTS = 3;

/** 同进程按规范路径串行化写入，避免同进程并发无谓触发跨进程文件锁冲突（零定时器）。 */
const inProcessLocks = new Map<string, Promise<void>>();

async function withInProcessMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = inProcessLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  const chained = previous.then(
    () => gate,
    () => gate,
  );
  inProcessLocks.set(key, chained);

  try {
    await previous.catch(() => undefined);
    return await fn();
  } finally {
    release();
    if (inProcessLocks.get(key) === chained) {
      inProcessLocks.delete(key);
    }
  }
}

function isErrnoCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as NodeJS.ErrnoException).code === code);
}

async function acquireAdvisoryLock(lockPath: string, lockStaleMs: number): Promise<void> {
  for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt++) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');
      } finally {
        await handle.close();
      }
      return;
    } catch (error) {
      if (!isErrnoCode(error, 'EEXIST')) {
        throw error;
      }

      let lockStat;
      try {
        lockStat = await stat(lockPath);
      } catch (statError) {
        if (isErrnoCode(statError, 'ENOENT')) {
          // 持有者刚释放锁，立即重试一次
          continue;
        }
        throw statError;
      }

      const isStale = lockStaleMs <= 0 || Date.now() - lockStat.mtimeMs >= lockStaleMs;
      if (isStale) {
        await rm(lockPath, { force: true }).catch(() => undefined);
        continue;
      }

      throw new Error(`Config file is locked by another process: ${lockPath}`);
    }
  }

  throw new Error(`Failed to acquire advisory lock for config file: ${lockPath}`);
}

/**
 * 原子安全写入配置文件：
 * 1. 获取 `<filePath>.lock` 独占锁（支持检测并清理过期锁，`finally` 必释放）
 * 2. 若目标已存在且 `createBackup !== false`，先复制到 `<filePath>.bak`
 * 3. 写入同目录 `<filePath>.tmp-<pid>-<random>`、`fsync`、恢复/应用 `mode`，再原子 `rename` 覆盖目标
 */
export async function writeFileAtomicWithBackup(
  filePath: string,
  content: string | Buffer,
  opts?: WriteFileAtomicOptions,
): Promise<WriteFileAtomicResult> {
  const resolvedPath = resolve(filePath);
  const lockStaleMs = opts?.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
  const createBackup = opts?.createBackup !== false;

  return withInProcessMutex(resolvedPath, async () => {
    await mkdir(dirname(resolvedPath), { recursive: true });

    const lockPath = `${resolvedPath}.lock`;
    let lockAcquired = false;
    await acquireAdvisoryLock(lockPath, lockStaleMs);
    lockAcquired = true;

    const tmpPath = `${resolvedPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    let backupPath: string | undefined;

    try {
      let existingMode: number | undefined;
      try {
        const existingStat = await stat(resolvedPath);
        existingMode = existingStat.mode & 0o777;
        if (createBackup) {
          backupPath = `${resolvedPath}.bak`;
          await copyFile(resolvedPath, backupPath);
          const backupMode = opts?.mode ?? existingMode;
          if (backupMode !== undefined) {
            await chmod(backupPath, backupMode).catch(() => undefined);
          }
        }
      } catch (statError) {
        if (!isErrnoCode(statError, 'ENOENT')) {
          throw statError;
        }
      }

      const targetMode = opts?.mode ?? existingMode;
      const tmpHandle = await open(tmpPath, 'wx', targetMode ?? 0o666);
      try {
        await tmpHandle.writeFile(content);
        await tmpHandle.sync().catch(() => undefined);
      } finally {
        await tmpHandle.close();
      }

      if (targetMode !== undefined) {
        await chmod(tmpPath, targetMode).catch(() => undefined);
      }

      await rename(tmpPath, resolvedPath);
      return backupPath ? { backupPath } : {};
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      if (lockAcquired) {
        await rm(lockPath, { force: true }).catch(() => undefined);
      }
    }
  });
}

// ────────────────────────────────────────────────────────────
// 保注释外科手术式 JSONC 编辑器
// ────────────────────────────────────────────────────────────

interface JsoncPropertyNode {
  readonly key: string;
  readonly keyStart: number;
  readonly keyEnd: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly valueNode: JsoncValueNode;
}

type JsoncValueNode =
  | {
      readonly kind: 'object';
      readonly start: number;
      readonly end: number;
      readonly properties: readonly JsoncPropertyNode[];
      readonly hasTrailingComma: boolean;
    }
  | {
      readonly kind: 'other';
      readonly start: number;
      readonly end: number;
    };

function detectLineEnding(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function detectIndentUnit(text: string): string {
  const lines = text.split(/\r?\n/u);
  let smallestSpaces = Infinity;
  let sawTab = false;
  for (const line of lines) {
    if (!line.trim() || /^\s*(?:\/\/|\/\*|\*)/u.test(line)) continue;
    const match = /^([ \t]+)/u.exec(line);
    if (!match) continue;
    const ws = match[1]!;
    if (ws.startsWith('\t')) {
      sawTab = true;
    } else if (ws.length > 0 && ws.length < smallestSpaces) {
      smallestSpaces = ws.length;
    }
  }
  if (sawTab && !Number.isFinite(smallestSpaces)) return '\t';
  if (Number.isFinite(smallestSpaces) && smallestSpaces >= 1 && smallestSpaces <= 8) {
    return ' '.repeat(smallestSpaces);
  }
  return '  ';
}

function getLineIndentAt(text: string, offset: number): { readonly indent: string; readonly isLineStart: boolean; readonly lineStart: number } {
  let lineStart = offset;
  while (lineStart > 0 && text[lineStart - 1] !== '\n' && text[lineStart - 1] !== '\r') {
    lineStart--;
  }
  const prefix = text.slice(lineStart, offset);
  const isLineStart = /^[ \t]*$/u.test(prefix);
  const match = /^([ \t]*)/u.exec(prefix);
  return {
    indent: match ? match[1]! : '',
    isLineStart,
    lineStart,
  };
}

class JsoncScanner {
  pos = 0;

  constructor(private readonly text: string) {}

  skipTrivia(): void {
    const len = this.text.length;
    while (this.pos < len) {
      const ch = this.text[this.pos]!;
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\ufeff') {
        this.pos++;
        continue;
      }
      if (ch === '/' && this.text[this.pos + 1] === '/') {
        this.pos += 2;
        while (this.pos < len && this.text[this.pos] !== '\n' && this.text[this.pos] !== '\r') {
          this.pos++;
        }
        continue;
      }
      if (ch === '/' && this.text[this.pos + 1] === '*') {
        this.pos += 2;
        const closeIdx = this.text.indexOf('*/', this.pos);
        if (closeIdx < 0) {
          throw new SyntaxError('Unterminated block comment in JSONC');
        }
        this.pos = closeIdx + 2;
        continue;
      }
      break;
    }
  }

  scanString(): { readonly start: number; readonly end: number; readonly value: string } {
    const start = this.pos;
    if (this.text[this.pos] !== '"') {
      throw new SyntaxError(`Expected '"' at offset ${this.pos}`);
    }
    this.pos++;
    const len = this.text.length;
    while (this.pos < len) {
      const ch = this.text[this.pos]!;
      if (ch === '\\') {
        this.pos += 2;
        continue;
      }
      if (ch === '"') {
        this.pos++;
        const raw = this.text.slice(start, this.pos);
        return { start, end: this.pos, value: JSON.parse(raw) as string };
      }
      this.pos++;
    }
    throw new SyntaxError(`Unterminated string starting at offset ${start}`);
  }

  parseValue(): JsoncValueNode {
    this.skipTrivia();
    if (this.pos >= this.text.length) {
      throw new SyntaxError('Unexpected end of JSONC input');
    }
    const ch = this.text[this.pos]!;
    if (ch === '{') {
      return this.parseObject();
    }
    if (ch === '[') {
      return this.parseArray();
    }
    if (ch === '"') {
      const str = this.scanString();
      return { kind: 'other', start: str.start, end: str.end };
    }
    const start = this.pos;
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      while (this.pos < this.text.length && /[-0-9eE.+]/u.test(this.text[this.pos]!)) {
        this.pos++;
      }
      return { kind: 'other', start, end: this.pos };
    }
    for (const literal of ['true', 'false', 'null'] as const) {
      if (this.text.startsWith(literal, this.pos)) {
        this.pos += literal.length;
        return { kind: 'other', start, end: this.pos };
      }
    }
    throw new SyntaxError(`Unexpected token '${ch}' at offset ${this.pos}`);
  }

  private parseArray(): JsoncValueNode {
    const start = this.pos;
    this.pos++; // '['
    this.skipTrivia();
    while (this.pos < this.text.length && this.text[this.pos] !== ']') {
      this.parseValue();
      this.skipTrivia();
      if (this.text[this.pos] === ',') {
        this.pos++;
        this.skipTrivia();
      } else if (this.text[this.pos] !== ']') {
        throw new SyntaxError(`Expected ',' or ']' at offset ${this.pos}`);
      }
    }
    if (this.text[this.pos] !== ']') {
      throw new SyntaxError(`Unterminated array starting at offset ${start}`);
    }
    this.pos++;
    return { kind: 'other', start, end: this.pos };
  }

  private parseObject(): Extract<JsoncValueNode, { readonly kind: 'object' }> {
    const start = this.pos;
    this.pos++; // '{'
    const properties: JsoncPropertyNode[] = [];
    let hasTrailingComma = false;

    this.skipTrivia();
    while (this.pos < this.text.length && this.text[this.pos] !== '}') {
      const keyToken = this.scanString();
      this.skipTrivia();
      if (this.text[this.pos] !== ':') {
        throw new SyntaxError(`Expected ':' after key "${keyToken.value}" at offset ${this.pos}`);
      }
      this.pos++; // ':'
      this.skipTrivia();
      const valueNode = this.parseValue();
      properties.push({
        key: keyToken.value,
        keyStart: keyToken.start,
        keyEnd: keyToken.end,
        valueStart: valueNode.start,
        valueEnd: valueNode.end,
        valueNode,
      });

      this.skipTrivia();
      if (this.text[this.pos] === ',') {
        this.pos++;
        this.skipTrivia();
        hasTrailingComma = this.text[this.pos] === '}';
      } else if (this.text[this.pos] === '}') {
        hasTrailingComma = false;
      } else {
        throw new SyntaxError(`Expected ',' or '}' at offset ${this.pos}`);
      }
    }

    if (this.text[this.pos] !== '}') {
      throw new SyntaxError(`Unterminated object starting at offset ${start}`);
    }
    this.pos++;
    return {
      kind: 'object',
      start,
      end: this.pos,
      properties,
      hasTrailingComma,
    };
  }
}

function buildNestedValue(pathSegments: readonly string[], leafValue: unknown): unknown {
  let current: unknown = leafValue;
  for (let i = pathSegments.length - 1; i >= 0; i--) {
    current = { [pathSegments[i]!]: current };
  }
  return current;
}

function formatJsonValueForIndent(value: unknown, baseIndent: string, indentUnit: string, eol: string): string {
  const raw = JSON.stringify(value, null, indentUnit);
  if (raw === undefined) {
    return 'null';
  }
  const lines = raw.split('\n');
  if (lines.length === 1) {
    return raw;
  }
  return lines.map((line, index) => (index === 0 ? line : `${baseIndent}${line}`)).join(eol);
}

function resolveObjectIndent(
  text: string,
  obj: Extract<JsoncValueNode, { readonly kind: 'object' }>,
  fallbackIndentUnit: string,
): { readonly closeIndent: string; readonly childIndent: string; readonly indentUnit: string } {
  const closeInfo = getLineIndentAt(text, obj.end - 1);
  const openInfo = getLineIndentAt(text, obj.start);
  const closeIndent = closeInfo.isLineStart ? closeInfo.indent : openInfo.indent;

  for (const prop of obj.properties) {
    const keyLine = getLineIndentAt(text, prop.keyStart);
    if (keyLine.isLineStart) {
      const childIndent = keyLine.indent;
      const derivedUnit =
        childIndent.startsWith(closeIndent) && childIndent.length > closeIndent.length
          ? childIndent.slice(closeIndent.length)
          : fallbackIndentUnit;
      return { closeIndent, childIndent, indentUnit: derivedUnit };
    }
  }

  return {
    closeIndent,
    childIndent: `${closeIndent}${fallbackIndentUnit}`,
    indentUnit: fallbackIndentUnit,
  };
}

function insertPropertyIntoJsoncObject(
  text: string,
  obj: Extract<JsoncValueNode, { readonly kind: 'object' }>,
  key: string,
  value: unknown,
  fileIndentUnit: string,
  eol: string,
): string {
  const { closeIndent, childIndent, indentUnit } = resolveObjectIndent(text, obj, fileIndentUnit);
  const encodedKey = JSON.stringify(key);
  const formattedValue = formatJsonValueForIndent(value, childIndent, indentUnit, eol);
  const entryText = `${encodedKey}: ${formattedValue}`;

  const closeBraceIndex = obj.end - 1;
  const interior = text.slice(obj.start + 1, closeBraceIndex);
  const isMultiline = interior.includes('\n') || interior.includes('\r');

  if (obj.properties.length === 0) {
    if (!isMultiline) {
      if (interior.trim().length === 0) {
        return `${text.slice(0, obj.start)}{${eol}${childIndent}${entryText}${eol}${closeIndent}}${text.slice(obj.end)}`;
      }
      // 单行空对象内部含有注释，如 `{ /* keep */ }`
      return `${text.slice(0, closeBraceIndex)}${eol}${childIndent}${entryText}${eol}${closeIndent}${text.slice(closeBraceIndex)}`;
    }
    const closeLine = getLineIndentAt(text, closeBraceIndex);
    if (closeLine.isLineStart) {
      return `${text.slice(0, closeLine.lineStart)}${childIndent}${entryText}${eol}${text.slice(closeLine.lineStart)}`;
    }
    return `${text.slice(0, closeBraceIndex)}${eol}${childIndent}${entryText}${eol}${closeIndent}${text.slice(closeBraceIndex)}`;
  }

  const lastProp = obj.properties[obj.properties.length - 1]!;
  const afterLastValue = text.slice(lastProp.valueEnd, closeBraceIndex);
  const hasCommentAfterLastValue = afterLastValue.includes('//') || afterLastValue.includes('/*');

  // 单行非空对象且无注释、插入值为单行时保持单行风格
  if (!isMultiline && !hasCommentAfterLastValue && !formattedValue.includes('\n') && !formattedValue.includes('\r')) {
    if (obj.hasTrailingComma) {
      const commaOffset = lastProp.valueEnd + afterLastValue.indexOf(',') + 1;
      return `${text.slice(0, commaOffset)} ${entryText}${text.slice(commaOffset)}`;
    }
    return `${text.slice(0, lastProp.valueEnd)}, ${entryText}${text.slice(lastProp.valueEnd)}`;
  }

  // 多行对象或末尾含注释：先在最后属性值的紧后位置补逗号（不破坏行尾注释）
  let updated = text;
  let adjustedCloseBraceIndex = closeBraceIndex;
  if (!obj.hasTrailingComma) {
    updated = `${updated.slice(0, lastProp.valueEnd)},${updated.slice(lastProp.valueEnd)}`;
    adjustedCloseBraceIndex += 1;
  }

  const closeLine = getLineIndentAt(updated, adjustedCloseBraceIndex);
  if (closeLine.isLineStart) {
    return `${updated.slice(0, closeLine.lineStart)}${childIndent}${entryText}${eol}${updated.slice(closeLine.lineStart)}`;
  }
  return `${updated.slice(0, adjustedCloseBraceIndex)}${eol}${childIndent}${entryText}${eol}${closeIndent}${updated.slice(adjustedCloseBraceIndex)}`;
}

function applySingleJsoncUpdate(
  text: string,
  rootObj: Extract<JsoncValueNode, { readonly kind: 'object' }>,
  rawKeyPath: string,
  value: unknown,
  fileIndentUnit: string,
  eol: string,
): string {
  // 若根对象已存在字面完全匹配的带点键（如 VS Code 的 "http.proxy"），直接原地更新
  const directMatch = findLastProperty(rootObj, rawKeyPath);
  const segments = directMatch ? [rawKeyPath] : rawKeyPath.split('.').filter((seg) => seg.length > 0);
  if (segments.length === 0) return text;

  let currentObj = rootObj;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const isLast = i === segments.length - 1;
    const existing = findLastProperty(currentObj, seg);

    if (existing) {
      if (isLast) {
        const keyLine = getLineIndentAt(text, existing.keyStart);
        const { indentUnit } = resolveObjectIndent(text, currentObj, fileIndentUnit);
        const formattedValue = formatJsonValueForIndent(value, keyLine.indent, indentUnit, eol);
        return `${text.slice(0, existing.valueStart)}${formattedValue}${text.slice(existing.valueEnd)}`;
      }
      if (existing.valueNode.kind === 'object') {
        currentObj = existing.valueNode;
        continue;
      }
      // 中间路径原本不是对象，替换为新嵌套对象
      const nestedValue = buildNestedValue(segments.slice(i + 1), value);
      const keyLine = getLineIndentAt(text, existing.keyStart);
      const { indentUnit } = resolveObjectIndent(text, currentObj, fileIndentUnit);
      const formattedValue = formatJsonValueForIndent(nestedValue, keyLine.indent, indentUnit, eol);
      return `${text.slice(0, existing.valueStart)}${formattedValue}${text.slice(existing.valueEnd)}`;
    }

    const insertVal = isLast ? value : buildNestedValue(segments.slice(i + 1), value);
    return insertPropertyIntoJsoncObject(text, currentObj, seg, insertVal, fileIndentUnit, eol);
  }

  return text;
}

function findLastProperty(
  obj: Extract<JsoncValueNode, { readonly kind: 'object' }>,
  key: string,
): JsoncPropertyNode | undefined {
  for (let i = obj.properties.length - 1; i >= 0; i--) {
    if (obj.properties[i]!.key === key) {
      return obj.properties[i];
    }
  }
  return undefined;
}

/**
 * 保注释外科手术式更新 JSON / JSONC 文本：
 * - 支持顶层键与点路径键（如 `'env.ANTHROPIC_BASE_URL'`）
 * - 完整保留 `//` 行注释、`/* *\/` 块注释、原始缩进与键顺序
 * - 已存在键原地替换值区间；不存在键按匹配缩进追加到目标对象末尾（必要时自动创建中间对象）
 */
export function surgicalUpdateJsonc(rawText: string, updates: Readonly<Record<string, unknown>>): string {
  const entries = Object.entries(updates).filter(([, val]) => val !== undefined);
  if (entries.length === 0) return rawText;

  const eol = detectLineEnding(rawText);
  const fileIndentUnit = detectIndentUnit(rawText);

  let currentText = rawText;
  const probe = new JsoncScanner(currentText);
  probe.skipTrivia();
  if (probe.pos >= currentText.length) {
    const prefix = currentText.length > 0 && !currentText.endsWith('\n') && !currentText.endsWith('\r') ? `${currentText}${eol}` : currentText;
    currentText = `${prefix}{}${eol}`;
  }

  for (const [keyPath, value] of entries) {
    const scanner = new JsoncScanner(currentText);
    const rootNode = scanner.parseValue();
    if (rootNode.kind !== 'object') {
      throw new Error('Root JSONC value must be an object');
    }
    currentText = applySingleJsoncUpdate(currentText, rootNode, keyPath, value, fileIndentUnit, eol);
  }

  return currentText;
}

// ────────────────────────────────────────────────────────────
// 保注释外科手术式 TOML 编辑器
// ────────────────────────────────────────────────────────────

type TomlScalarValue = string | number | boolean;

interface TomlSectionSpan {
  readonly segments: readonly string[];
  readonly headerLineIndex: number;
  readonly endLineIndex: number;
  readonly lastEntryLineIndex: number;
  readonly indent: string;
}

interface TomlAssignmentSpan {
  readonly fullSegments: readonly string[];
  readonly valueStart: number;
  readonly valueEnd: number;
}

interface TomlDocumentIndex {
  readonly assignments: readonly TomlAssignmentSpan[];
  readonly sections: readonly TomlSectionSpan[];
  readonly firstSectionLineIndex: number;
  readonly lastTopLevelLineIndex: number;
  readonly lineStarts: readonly number[];
  readonly lines: readonly string[];
}

function escapeTomlString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    const code = value.charCodeAt(i);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\f') out += '\\f';
    else if (ch === '\r') out += '\\r';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  out += '"';
  return out;
}

function formatTomlValue(value: TomlScalarValue): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'nan';
    if (value === Infinity) return 'inf';
    if (value === -Infinity) return '-inf';
    return String(value);
  }
  return escapeTomlString(value);
}

function formatTomlKeySegment(segment: string): string {
  return /^[A-Za-z0-9_-]+$/u.test(segment) ? segment : escapeTomlString(segment);
}

function formatTomlKeyPath(segments: readonly string[]): string {
  return segments.map(formatTomlKeySegment).join('.');
}

function parseTomlKeySegments(raw: string): string[] {
  const input = raw.trim();
  const segments: string[] = [];
  let pos = 0;
  const len = input.length;

  while (pos < len) {
    while (pos < len && (input[pos] === ' ' || input[pos] === '\t')) pos++;
    if (pos >= len) break;

    // 兼容 `[section].key` 写法
    if (pos === 0 && input[pos] === '[') {
      const closeBracket = findTomlClosingBracket(input, 1);
      if (closeBracket > 1) {
        const inner = parseTomlKeySegments(input.slice(1, closeBracket));
        segments.push(...inner);
        pos = closeBracket + 1;
        while (pos < len && (input[pos] === ' ' || input[pos] === '\t')) pos++;
        if (input[pos] === '.') pos++;
        continue;
      }
    }

    const ch = input[pos]!;
    if (ch === '"') {
      const start = pos;
      pos++;
      while (pos < len) {
        if (input[pos] === '\\') {
          pos += 2;
          continue;
        }
        if (input[pos] === '"') {
          pos++;
          break;
        }
        pos++;
      }
      const rawQuoted = input.slice(start, pos);
      try {
        segments.push(JSON.parse(rawQuoted) as string);
      } catch {
        segments.push(rawQuoted.slice(1, -1));
      }
    } else if (ch === "'") {
      const start = pos + 1;
      const closeIdx = input.indexOf("'", start);
      if (closeIdx < 0) {
        segments.push(input.slice(start));
        pos = len;
      } else {
        segments.push(input.slice(start, closeIdx));
        pos = closeIdx + 1;
      }
    } else {
      const start = pos;
      while (pos < len && input[pos] !== '.' && input[pos] !== ' ' && input[pos] !== '\t') {
        pos++;
      }
      const bare = input.slice(start, pos);
      if (bare) segments.push(bare);
    }

    while (pos < len && (input[pos] === ' ' || input[pos] === '\t')) pos++;
    if (input[pos] === '.') {
      pos++;
    } else {
      break;
    }
  }

  return segments;
}

function findTomlClosingBracket(line: string, fromIndex: number): number {
  let i = fromIndex;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '"') {
      i++;
      while (i < line.length) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      i = end < 0 ? line.length : end + 1;
      continue;
    }
    if (ch === ']') return i;
    i++;
  }
  return -1;
}

function findEqualsOutsideQuotes(line: string): number {
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '"') {
      i++;
      while (i < line.length) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      i = end < 0 ? line.length : end + 1;
      continue;
    }
    if (ch === '#') return -1;
    if (ch === '=') return i;
    i++;
  }
  return -1;
}

/** 扫描 TOML 值跨度（从 `startOffset` 开始，支持跨行字符串/数组/内联表，精准止于行内 `#` 注释之前）。 */
function scanTomlValueEnd(text: string, valueStart: number): number {
  const len = text.length;
  if (valueStart >= len) return valueStart;

  if (text.startsWith('"""', valueStart)) {
    let i = valueStart + 3;
    while (i < len) {
      if (text[i] === '\\') {
        i += 2;
        continue;
      }
      if (text.startsWith('"""', i)) {
        i += 3;
        while (i < len && text[i] === '"') i++;
        return i;
      }
      i++;
    }
    return len;
  }

  if (text.startsWith("'''", valueStart)) {
    const closeIdx = text.indexOf("'''", valueStart + 3);
    if (closeIdx < 0) return len;
    let i = closeIdx + 3;
    while (i < len && text[i] === "'") i++;
    return i;
  }

  const first = text[valueStart]!;
  if (first === '"') {
    let i = valueStart + 1;
    while (i < len && text[i] !== '\n' && text[i] !== '\r') {
      if (text[i] === '\\') {
        i += 2;
        continue;
      }
      if (text[i] === '"') return i + 1;
      i++;
    }
    return i;
  }

  if (first === "'") {
    let i = valueStart + 1;
    while (i < len && text[i] !== '\n' && text[i] !== '\r') {
      if (text[i] === "'") return i + 1;
      i++;
    }
    return i;
  }

  if (first === '[' || first === '{') {
    let depth = 0;
    let i = valueStart;
    while (i < len) {
      if (text.startsWith('"""', i)) {
        i = scanTomlValueEnd(text, i);
        continue;
      }
      if (text.startsWith("'''", i)) {
        i = scanTomlValueEnd(text, i);
        continue;
      }
      const ch = text[i]!;
      if (ch === '"' || ch === "'") {
        i = scanTomlValueEnd(text, i);
        continue;
      }
      if (ch === '#') {
        while (i < len && text[i] !== '\n' && text[i] !== '\r') i++;
        continue;
      }
      if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    return len;
  }

  // 标量值（数字、布尔、日期等）：扫到行内 `#` 注释或行尾并回退尾部空白
  let i = valueStart;
  while (i < len && text[i] !== '\n' && text[i] !== '\r' && text[i] !== '#') {
    i++;
  }
  while (i > valueStart && (text[i - 1] === ' ' || text[i - 1] === '\t')) {
    i--;
  }
  return i;
}

function segmentsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function indexTomlDocument(text: string): TomlDocumentIndex {
  const lines: string[] = [];
  const lineStarts: number[] = [];

  let offset = 0;
  while (offset <= text.length) {
    lineStarts.push(offset);
    const lfIdx = text.indexOf('\n', offset);
    if (lfIdx < 0) {
      lines.push(text.slice(offset));
      break;
    }
    const rawLine = text.slice(offset, lfIdx);
    lines.push(rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine);
    offset = lfIdx + 1;
    if (offset === text.length) {
      // 保留末尾空行索引以定位行尾，但不当作内容行
      break;
    }
  }

  const assignments: TomlAssignmentSpan[] = [];
  const sections: {
    segments: readonly string[];
    headerLineIndex: number;
    endLineIndex: number;
    lastEntryLineIndex: number;
    indent: string;
  }[] = [];

  let currentSection: readonly string[] | null = [];
  let activeSectionObj: (typeof sections)[number] | undefined;
  let firstSectionLineIndex = -1;
  let lastTopLevelLineIndex = -1;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    // `[[array_of_tables]]`：视为新节边界但不参与普通 `[table]` 匹配
    if (trimmed.startsWith('[[')) {
      if (firstSectionLineIndex < 0) firstSectionLineIndex = lineIdx;
      if (activeSectionObj) activeSectionObj.endLineIndex = lineIdx - 1;
      activeSectionObj = undefined;
      currentSection = null;
      continue;
    }

    // `[section.header]`
    if (trimmed.startsWith('[')) {
      const closeIdx = findTomlClosingBracket(trimmed, 1);
      if (closeIdx > 1) {
        const remainder = trimmed.slice(closeIdx + 1).trim();
        if (remainder === '' || remainder.startsWith('#')) {
          if (firstSectionLineIndex < 0) firstSectionLineIndex = lineIdx;
          if (activeSectionObj) activeSectionObj.endLineIndex = lineIdx - 1;
          const headerSegments = parseTomlKeySegments(trimmed.slice(1, closeIdx));
          currentSection = headerSegments;
          activeSectionObj = {
            segments: headerSegments,
            headerLineIndex: lineIdx,
            endLineIndex: lines.length - 1,
            lastEntryLineIndex: lineIdx,
            indent: '',
          };
          sections.push(activeSectionObj);
          continue;
        }
      }
    }

    const eqIndex = findEqualsOutsideQuotes(line);
    if (eqIndex < 0) continue;

    const lhsRaw = line.slice(0, eqIndex);
    const keySegments = parseTomlKeySegments(lhsRaw);
    if (keySegments.length === 0) continue;

    let valueOffsetInLine = eqIndex + 1;
    while (valueOffsetInLine < line.length && (line[valueOffsetInLine] === ' ' || line[valueOffsetInLine] === '\t')) {
      valueOffsetInLine++;
    }
    const valueStart = lineStarts[lineIdx]! + valueOffsetInLine;
    const valueEnd = scanTomlValueEnd(text, valueStart);

    // 若值跨越多行，跳过后续已属于该值的行
    let endLineIdx = lineIdx;
    while (endLineIdx + 1 < lineStarts.length && lineStarts[endLineIdx + 1]! < valueEnd) {
      endLineIdx++;
    }

    if (currentSection !== null) {
      assignments.push({
        fullSegments: [...currentSection, ...keySegments],
        valueStart,
        valueEnd,
      });

      if (activeSectionObj) {
        activeSectionObj.lastEntryLineIndex = endLineIdx;
        if (!activeSectionObj.indent) {
          const indentMatch = /^([ \t]+)/u.exec(line);
          if (indentMatch) activeSectionObj.indent = indentMatch[1]!;
        }
      } else {
        lastTopLevelLineIndex = endLineIdx;
      }
    }

    lineIdx = endLineIdx;
  }

  return {
    assignments,
    sections,
    firstSectionLineIndex,
    lastTopLevelLineIndex,
    lineStarts,
    lines,
  };
}

function insertLineAfterIndex(text: string, lineIndex: number, newLine: string, eol: string): string {
  const doc = indexTomlDocument(text);
  const start = doc.lineStarts[lineIndex]!;
  const lineText = doc.lines[lineIndex]!;
  const lineContentEnd = start + lineText.length;

  // 若该行后已有换行符，在换行符后插入新行并附带同样换行符；否则补一个换行符再接新行
  if (text.startsWith('\r\n', lineContentEnd)) {
    const afterEol = lineContentEnd + 2;
    return `${text.slice(0, afterEol)}${newLine}${eol}${text.slice(afterEol)}`;
  }
  if (text[lineContentEnd] === '\n') {
    const afterEol = lineContentEnd + 1;
    return `${text.slice(0, afterEol)}${newLine}${eol}${text.slice(afterEol)}`;
  }
  return `${text.slice(0, lineContentEnd)}${eol}${newLine}${text.slice(lineContentEnd)}`;
}

function applySingleTomlUpdate(text: string, rawKeyPath: string, value: TomlScalarValue, eol: string): string {
  const targetSegments = parseTomlKeySegments(rawKeyPath);
  if (targetSegments.length === 0) return text;

  const formattedValue = formatTomlValue(value);
  const doc = indexTomlDocument(text);

  // 1. 若完整路径已存在（无论在顶层、点键或某 [section] 下），直接原地替换值跨度，保留行内注释与原排版
  for (let i = doc.assignments.length - 1; i >= 0; i--) {
    const assignment = doc.assignments[i]!;
    if (segmentsEqual(assignment.fullSegments, targetSegments)) {
      return `${text.slice(0, assignment.valueStart)}${formattedValue}${text.slice(assignment.valueEnd)}`;
    }
  }

  const hadTrailingNewline = text.endsWith('\n') || text.endsWith('\r');

  // 2. 新增顶层键：插入到第一个 [section] 之前的顶层区域末尾
  if (targetSegments.length === 1) {
    const keyLine = `${formatTomlKeySegment(targetSegments[0]!)} = ${formattedValue}`;
    if (text.trim().length === 0) {
      return text.length > 0 ? `${text}${text.endsWith('\n') || text.endsWith('\r') ? '' : eol}${keyLine}${eol}` : `${keyLine}${eol}`;
    }
    if (doc.lastTopLevelLineIndex >= 0) {
      return insertLineAfterIndex(text, doc.lastTopLevelLineIndex, keyLine, eol);
    }
    if (doc.firstSectionLineIndex >= 0) {
      // 文件开头无顶层键值，直接插在首个 [section] 之前（保留前置注释）
      let insertBeforeLine = doc.firstSectionLineIndex;
      while (insertBeforeLine > 0 && doc.lines[insertBeforeLine - 1]!.trim() === '') {
        insertBeforeLine--;
      }
      if (insertBeforeLine === 0) {
        return `${keyLine}${eol}${eol}${text}`;
      }
      return insertLineAfterIndex(text, insertBeforeLine - 1, keyLine, eol);
    }
    const separator = hadTrailingNewline ? '' : eol;
    return `${text}${separator}${keyLine}${hadTrailingNewline ? eol : ''}`;
  }

  // 3. 新增带节路径键：优先插入已有匹配 [section] 的最后一个赋值行之后
  const sectionSegments = targetSegments.slice(0, -1);
  const leafKey = targetSegments[targetSegments.length - 1]!;
  const matchedSection = [...doc.sections].reverse().find((sec) => segmentsEqual(sec.segments, sectionSegments));

  if (matchedSection) {
    const newLine = `${matchedSection.indent}${formatTomlKeySegment(leafKey)} = ${formattedValue}`;
    return insertLineAfterIndex(text, matchedSection.lastEntryLineIndex, newLine, eol);
  }

  // 4. 目标 [section] 尚不存在：在文件末尾追加新节
  const headerLine = `[${formatTomlKeyPath(sectionSegments)}]`;
  const entryLine = `${formatTomlKeySegment(leafKey)} = ${formattedValue}`;
  const block = `${headerLine}${eol}${entryLine}`;

  if (text.trim().length === 0) {
    if (text.length === 0) return `${block}${eol}`;
    const sep = text.endsWith('\n') || text.endsWith('\r') ? '' : eol;
    return `${text}${sep}${block}${eol}`;
  }

  const trimmedEnd = text.replace(/[ \t]+$/u, '');
  if (trimmedEnd.endsWith(`${eol}${eol}`) || trimmedEnd.endsWith('\n\n')) {
    return `${text}${block}${hadTrailingNewline ? eol : ''}`;
  }
  const sep = hadTrailingNewline ? eol : `${eol}${eol}`;
  return `${text}${sep}${block}${hadTrailingNewline ? eol : ''}`;
}

/**
 * 保注释外科手术式更新 TOML 文本：
 * - 支持顶层键（如 `'model'`）与节路径键（如 `'model_providers.magpie.base_url'`）
 * - 完整保留 `#` 整行注释、行内注释、空行与节顺序
 * - 已存在键原地替换值；不存在键自动插入对应节或追加新节
 */
export function surgicalUpdateToml(rawText: string, updates: Readonly<Record<string, TomlScalarValue>>): string {
  const entries = Object.entries(updates);
  if (entries.length === 0) return rawText;

  const eol = detectLineEnding(rawText);
  let currentText = rawText;
  for (const [keyPath, value] of entries) {
    currentText = applySingleTomlUpdate(currentText, keyPath, value, eol);
  }
  return currentText;
}
