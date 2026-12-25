/**
 * 终端输出流扫描器与 UTF-8 安全回放缓冲（参考 Kettu terminal-host 设计）：
 * - `TerminalReplayBuffer`：按 UTF-8 字节上限（默认 512KB）保留尾部输出，裁剪时跳过 UTF-8 续字节并推进到首个换行符，
 *   避免切半个多字节字符或残缺 ANSI 转义序列导致重连/切标签时花屏；
 * - `TerminalOutputScanner`：跨数据块（carry buffer）实时扫描 OSC 0/2 窗口标题、DECSET `?2004h/l`（Bracketed Paste）、
 *   DECSET `?1049/?1047/?47h/l`（备用屏幕 TUI）与本地开发服务器 URL（`localhost` / `127.0.0.1` / `0.0.0.0`）；
 * - `formatCommandTitle`：剥离 `node` / `python` / `env` 等解释器包装，将前台命令收敛为简洁可读的标签标题。
 */
import { basename } from 'node:path';

export const DEFAULT_REPLAY_MAX_BYTES = 512 * 1024;
const MAX_CHUNKS_BEFORE_COMPACT = 512;
const SKIP_PARTIAL_LINE_LIMIT = 4_096;
const MAX_CARRY_CHARS = 512;
const MAX_TITLE_CHARS = 40;
const MAX_DETECTED_URLS = 16;

/** 从 UTF-8 Buffer 截取末尾最多 `maxBytes` 字节，并跳过截断位置处的 UTF-8 续字节（10xxxxxx）。 */
export function trimUtf8Tail(buf: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0) return Buffer.alloc(0);
  if (buf.length <= maxBytes) return buf;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start);
}

/** 字节上限可控的 UTF-8 安全环形回放缓冲。 */
export class TerminalReplayBuffer {
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private trimmed = false;

  constructor(private readonly maxBytes: number = DEFAULT_REPLAY_MAX_BYTES) {}

  append(text: string): void {
    if (!text) return;
    const buf = Buffer.from(text, 'utf8');
    if (buf.length >= this.maxBytes) {
      this.chunks = [trimUtf8Tail(buf, this.maxBytes)];
      this.totalBytes = this.chunks[0]!.length;
      this.trimmed = true;
      return;
    }
    this.chunks.push(buf);
    this.totalBytes += buf.length;
    if (this.totalBytes > this.maxBytes || this.chunks.length > MAX_CHUNKS_BEFORE_COMPACT) {
      this.compact();
    }
  }

  clear(): void {
    this.chunks = [];
    this.totalBytes = 0;
    this.trimmed = false;
  }

  snapshot(): string {
    if (this.chunks.length === 0) return '';
    const merged = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.totalBytes);
    let text = merged.toString('utf8');
    if (this.trimmed) {
      // 跳过可能被截断的首行（含半截 ANSI 转义序列），避免重放开头乱码
      const nl = text.indexOf('\n');
      if (nl >= 0 && nl < SKIP_PARTIAL_LINE_LIMIT) {
        text = text.slice(nl + 1);
      }
    }
    return text;
  }

  private compact(): void {
    const merged = Buffer.concat(this.chunks, this.totalBytes);
    if (merged.length > this.maxBytes) {
      const tail = trimUtf8Tail(merged, this.maxBytes);
      this.chunks = [Buffer.from(tail)];
      this.totalBytes = tail.length;
      this.trimmed = true;
    } else {
      this.chunks = [merged];
      this.totalBytes = merged.length;
    }
  }
}

// 剥离 ANSI 转义序列以便检测 URL 或清洗标题
const ANSI_ESCAPE_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/gu;
const LOCAL_URL_GLOBAL_RE = /\b(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d{2,5})(?:\/[^\s"'<>)\]}.,;:]*)?)/giu;

/** 解析本地 URL 的主机、端口与规范化 URL；非本地 HTTP/HTTPS 地址返回 `undefined`。 */
export function parseLocalUrlPort(rawUrl: string): { host: string; port: number; url: string } | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  const rawHost = parsed.hostname.toLowerCase();
  const isLocal =
    rawHost === 'localhost' ||
    rawHost === '127.0.0.1' ||
    rawHost === '0.0.0.0' ||
    rawHost === '::1' ||
    rawHost === '::' ||
    rawHost === '[::1]' ||
    rawHost === '[::]';
  if (!isLocal) return undefined;
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;

  let host = rawHost;
  let url = trimmed;
  if (host === '0.0.0.0' || host === '::' || host === '[::]') {
    host = 'localhost';
    url = trimmed.replace(/^(https?:\/\/)(?:0\.0\.0\.0|\[::\])(?=[:/]|$)/iu, '$1localhost');
  } else if (host === '::1') {
    host = '[::1]';
  }
  return { host, port, url };
}

/** 从终端输出文本中提取全部唯一的本地开发服务器 URL（自动将 `0.0.0.0` / `[::]` 规范化为 `localhost`）。 */
export function findAllLocalDevUrls(rawText: string): string[] {
  if (!rawText) return [];
  const clean = rawText.replace(ANSI_ESCAPE_RE, '');
  const results: string[] = [];
  const seen = new Set<string>();
  LOCAL_URL_GLOBAL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LOCAL_URL_GLOBAL_RE.exec(clean)) !== null) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) continue;
    let url = match[1]!.replace(/[),.;:'"]+$/u, '');
    url = url.replace(/^(https?:\/\/)(?:0\.0\.0\.0|\[::\])(?=:)/iu, '$1localhost');
    if (!seen.has(url)) {
      seen.add(url);
      results.push(url);
    }
  }
  return results;
}

/** 从终端输出文本中提取本地开发服务器 URL（自动将 `0.0.0.0` / `[::]` 规范化为 `localhost`）。 */
export function findLocalDevUrl(rawText: string): string | undefined {
  return findAllLocalDevUrls(rawText)[0];
}

const INTERPRETER_SHIMS = new Set([
  'env',
  'node',
  'nodejs',
  'python',
  'python3',
  'ruby',
  'perl',
  'sh',
  'bash',
  'zsh',
  'fish',
  'pwsh',
  'powershell',
  'cmd',
]);

function stripExe(name: string): string {
  return name.replace(/\.exe$/iu, '');
}

/** 清理 OSC 0/2 标题字符串（移除路径前缀、`Administrator:`、控制字符并限长）。 */
export function sanitizeWindowTitle(raw: string): string | undefined {
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]/gu, ' ')
    .replace(/^Administrator:\s*/iu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return undefined;
  // 常见 shell prompt 会把 `user@host: ~/path` 写入 OSC 0；若包含冒号后的路径且像 shell，交给调用方决定
  return cleaned.length > MAX_TITLE_CHARS ? `${cleaned.slice(0, MAX_TITLE_CHARS - 1)}…` : cleaned;
}

/** 将前台进程 argv 格式化为简短标签名（剥离 node/python 等解释器前缀与目录路径）。 */
export function formatCommandTitle(argv: readonly string[]): string | undefined {
  const parts = argv.map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;

  let index = 0;
  // 跳过 env 及 env 参数（如 `env FOO=1 node ...`）
  while (index < parts.length) {
    const base = stripExe(basename(parts[index]!)).toLowerCase();
    if (base === 'env') {
      index += 1;
      while (index < parts.length && (parts[index]!.startsWith('-') || parts[index]!.includes('='))) {
        index += 1;
      }
      continue;
    }
    break;
  }

  if (index >= parts.length) return undefined;
  let cmdBase = stripExe(basename(parts[index]!));
  let restIndex = index + 1;

  // 若首项是 node/python 等解释器且后面有脚本路径，则提炼实际脚本/工具名
  if (INTERPRETER_SHIMS.has(cmdBase.toLowerCase())) {
    let probe = restIndex;
    while (probe < parts.length && parts[probe]!.startsWith('-')) {
      probe += 1;
    }
    if (probe < parts.length && !parts[probe]!.startsWith('-')) {
      const script = stripExe(basename(parts[probe]!));
      if (script && script !== '-c' && script !== '-e') {
        cmdBase = script;
        restIndex = probe + 1;
      }
    }
  }

  const args: string[] = [];
  for (let i = restIndex; i < parts.length && args.length < 2; i += 1) {
    const token = parts[i]!;
    if (!token) continue;
    // 跳过冗长的绝对路径参数，仅保留短参数/子命令
    const compact = token.includes('/') || token.includes('\\') ? basename(token) : token;
    if (compact) args.push(compact);
  }

  const joined = [cmdBase, ...args].join(' ').trim();
  if (!joined) return undefined;
  return joined.length > MAX_TITLE_CHARS ? `${joined.slice(0, MAX_TITLE_CHARS - 1)}…` : joined;
}

export interface TerminalScanChanges {
  readonly oscTitleChanged: boolean;
  readonly detectedUrlChanged: boolean;
  readonly altScreenChanged: boolean;
  readonly bracketedPasteChanged: boolean;
}

/**
 * 跨 chunk 终端输出扫描器：跟踪 OSC 0/2 标题、DECSET 私有模式与本地 dev-server URL。
 */
export class TerminalOutputScanner {
  private carry = '';
  private detectedUrls: string[] = [];
  oscTitle: string | undefined;
  detectedUrl: string | undefined;
  altScreen = false;
  bracketedPaste = false;

  /** 返回当前会话已探测到的全部唯一本地开发服务器 URL（最多 16 条，按最近发现顺序排列）。 */
  getDetectedUrls(): readonly string[] {
    return [...this.detectedUrls];
  }

  scan(chunk: string): TerminalScanChanges {
    const prevTitle = this.oscTitle;
    const prevUrl = this.detectedUrl;
    const prevUrlSet = new Set(this.detectedUrls);
    let addedNewUrl = false;
    const prevAlt = this.altScreen;
    const prevPaste = this.bracketedPaste;

    const text = this.carry + chunk;
    // 保留尾部可能尚未闭合的 ESC 序列或行片段，留待下一 chunk 拼接
    let nextCarry = '';
    const lastEsc = text.lastIndexOf('\x1b');
    if (lastEsc >= 0 && text.length - lastEsc <= MAX_CARRY_CHARS) {
      const tail = text.slice(lastEsc);
      // 尚未看到终止符的 OSC 或 CSI
      if (/^\x1b\][^\x07\x1b]*$/u.test(tail) || /^\x1b\[[0-?]*[ -/]*$/u.test(tail) || tail === '\x1b') {
        nextCarry = tail;
      }
    }
    const scanText = nextCarry ? text.slice(0, text.length - nextCarry.length) : text;

    // 1. 扫描 OSC 0 / OSC 2 窗口标题（\x1b]0;title\x07 或 \x1b]2;title\x1b\\）
    const oscRe = /\x1b\](?:0|2);([^\x07\x1b]*)(?:\x07|\x1b\\)/gu;
    let m: RegExpExecArray | null;
    while ((m = oscRe.exec(scanText)) !== null) {
      const next = sanitizeWindowTitle(m[1] ?? '');
      if (next) this.oscTitle = next;
    }

    // 2. 扫描 DECSET / DECRST 私有模式（?2004 Bracketed Paste，?47 / ?1047 / ?1049 Alt Screen）
    const modeRe = /\x1b\[\?([0-9;]+)([hl])/gu;
    while ((m = modeRe.exec(scanText)) !== null) {
      const enabled = m[2] === 'h';
      for (const code of m[1]!.split(';')) {
        if (code === '2004') {
          this.bracketedPaste = enabled;
        } else if (code === '47' || code === '1047' || code === '1049') {
          this.altScreen = enabled;
        }
      }
    }

    // 3. 扫描本地开发服务器 URL（保留全部唯一地址并维护最新地址）
    const cleanText = scanText.replace(ANSI_ESCAPE_RE, '');
    const foundUrls = findAllLocalDevUrls(cleanText);
    for (const url of foundUrls) {
      if (!prevUrlSet.has(url)) {
        addedNewUrl = true;
        prevUrlSet.add(url);
      }
      this.recordDetectedUrl(url);
    }
    if (foundUrls.length > 0) {
      this.detectedUrl = foundUrls[foundUrls.length - 1];
    }

    if (!nextCarry) {
      const lastNl = scanText.lastIndexOf('\n');
      const tailLine = lastNl >= 0 ? scanText.slice(lastNl + 1) : scanText;
      if (tailLine.length > 0 && tailLine.length <= 160 && /https?:\/\//iu.test(tailLine)) {
        nextCarry = tailLine;
      }
    }
    this.carry = nextCarry.length > MAX_CARRY_CHARS ? nextCarry.slice(-MAX_CARRY_CHARS) : nextCarry;

    return {
      oscTitleChanged: this.oscTitle !== prevTitle,
      detectedUrlChanged: this.detectedUrl !== prevUrl || addedNewUrl,
      altScreenChanged: this.altScreen !== prevAlt,
      bracketedPasteChanged: this.bracketedPaste !== prevPaste,
    };
  }

  reset(): void {
    this.carry = '';
    this.detectedUrls = [];
    this.oscTitle = undefined;
    this.detectedUrl = undefined;
    this.altScreen = false;
    this.bracketedPaste = false;
  }

  private recordDetectedUrl(url: string): void {
    const existingIdx = this.detectedUrls.indexOf(url);
    if (existingIdx >= 0) {
      this.detectedUrls.splice(existingIdx, 1);
    }
    this.detectedUrls.push(url);
    if (this.detectedUrls.length > MAX_DETECTED_URLS) {
      this.detectedUrls.splice(0, this.detectedUrls.length - MAX_DETECTED_URLS);
    }
  }
}
