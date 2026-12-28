/**
 * Claude Code 本地历史会话扫描与读取：
 * Claude Code 将会话以 JSONL 保存在 `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`。
 */
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { cleanReplayUserText } from '../vm/context.ts';

export interface ClaudeDiskSession {
  readonly id: string;
  readonly filePath: string;
  readonly cwd: string;
  readonly updatedAt: number;
  readonly title?: string;
}

const MAX_TITLE_CHARS = 80;
const MAX_SCAN_DIRS = 40;
const MAX_SESSIONS_PER_DIR = 80;
const FULL_SUMMARY_READ_LIMIT = 128 * 1024;
const HEAD_SUMMARY_READ_BYTES = 64 * 1024;
const TAIL_SUMMARY_READ_BYTES = 32 * 1024;
const SUMMARY_CACHE_MAX_ENTRIES = 4_000;
const SUMMARY_READ_CONCURRENCY = 8;

interface CachedClaudeSummary {
  readonly mtimeMs: number;
  readonly size: number;
  readonly summary: { readonly cwd?: string; readonly title?: string; readonly hasContent: boolean } | undefined;
}

const summaryCache = new Map<string, CachedClaudeSummary>();

function getCachedSummary(filePath: string, mtimeMs: number, size: number): CachedClaudeSummary | undefined {
  const hit = summaryCache.get(filePath);
  if (!hit || hit.mtimeMs !== mtimeMs || hit.size !== size) return undefined;
  summaryCache.delete(filePath);
  summaryCache.set(filePath, hit);
  return hit;
}

function setCachedSummary(
  filePath: string,
  mtimeMs: number,
  size: number,
  summary: CachedClaudeSummary['summary'],
): void {
  if (summaryCache.has(filePath)) summaryCache.delete(filePath);
  summaryCache.set(filePath, { mtimeMs, size, summary });
  if (summaryCache.size > SUMMARY_CACHE_MAX_ENTRIES) {
    const oldest = summaryCache.keys().next().value;
    if (oldest !== undefined) summaryCache.delete(oldest);
  }
}

type HeadTailResult =
  | { readonly ok: true; readonly head: readonly string[]; readonly tail: readonly string[] }
  | { readonly ok: false };

async function readHeadTailLines(filePath: string, fileSize: number): Promise<HeadTailResult> {
  let handle;
  try {
    handle = await open(filePath, 'r');
    if (fileSize <= FULL_SUMMARY_READ_LIMIT) {
      const buf = Buffer.allocUnsafe(fileSize);
      const { bytesRead } = await handle.read(buf, 0, fileSize, 0);
      if (bytesRead <= 0) return { ok: false };
      return { ok: true, head: buf.subarray(0, bytesRead).toString('utf8').split('\n'), tail: [] };
    }
    const headBuf = Buffer.allocUnsafe(HEAD_SUMMARY_READ_BYTES);
    const headRes = await handle.read(headBuf, 0, HEAD_SUMMARY_READ_BYTES, 0);
    const headSlice = headBuf.subarray(0, headRes.bytesRead);
    const lastNl = headSlice.lastIndexOf(0x0a);
    const headText = (lastNl >= 0 ? headSlice.subarray(0, lastNl) : headSlice).toString('utf8');

    const tailOffset = Math.max(0, fileSize - TAIL_SUMMARY_READ_BYTES);
    const tailLen = Math.min(TAIL_SUMMARY_READ_BYTES, fileSize - tailOffset);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const tailRes = await handle.read(tailBuf, 0, tailLen, tailOffset);
    const tailSlice = tailBuf.subarray(0, tailRes.bytesRead);
    const firstNl = tailSlice.indexOf(0x0a);
    const tailText = (firstNl >= 0 ? tailSlice.subarray(firstNl + 1) : tailSlice).toString('utf8');

    return { ok: true, head: headText.split('\n'), tail: tailText.split('\n') };
  } catch {
    return { ok: false };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Claude Code 将工作区绝对路径中的非字母数字字符替换为 `-` 作为项目目录名。 */
export function encodeClaudeProjectDir(workspacePath: string): string {
  return resolve(workspacePath).replace(/[^a-zA-Z0-9]/gu, '-');
}

export function resolveClaudeConfigDir(env?: Readonly<Record<string, string | undefined>>): string {
  const custom = (env ? env.CLAUDE_CONFIG_DIR : process.env.CLAUDE_CONFIG_DIR)?.trim();
  if (custom) return resolve(custom);
  const home = env?.HOME ?? env?.USERPROFILE ?? homedir();
  return join(home, '.claude');
}

/** 扫描当前工作区及最近项目的 Claude Code 历史会话。 */
export async function scanClaudeSessions(
  workspacePath: string,
  claudeConfigDir = resolveClaudeConfigDir(),
  extraProjectPaths: readonly string[] = [],
): Promise<ClaudeDiskSession[]> {
  const projectsRoot = join(claudeConfigDir, 'projects');
  const encodedCurrent = encodeClaudeProjectDir(workspacePath);
  const priorityFallback = new Map<string, string>([[encodedCurrent, resolve(workspacePath)]]);
  for (const extra of extraProjectPaths) {
    const trimmed = extra.trim();
    if (!trimmed) continue;
    const encoded = encodeClaudeProjectDir(trimmed);
    if (!priorityFallback.has(encoded)) {
      priorityFallback.set(encoded, resolve(trimmed));
    }
  }

  const dirEntries = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
  const subdirs = dirEntries.filter((d) => d.isDirectory());

  // 当前工作区及已知最近项目优先，其余项目目录按最近修改时间排序后再截取（供跨项目会话面板展示）
  const priorityDirs: string[] = [];
  if (subdirs.some((d) => d.name === encodedCurrent)) {
    priorityDirs.push(encodedCurrent);
  }
  for (const d of subdirs) {
    if (d.name !== encodedCurrent && priorityFallback.has(d.name)) {
      priorityDirs.push(d.name);
    }
  }
  const remaining = subdirs.filter((d) => !priorityFallback.has(d.name));
  const remainingWithStats = await Promise.all(
    remaining.map(async (d) => {
      const st = await stat(join(projectsRoot, d.name)).catch(() => undefined);
      return { name: d.name, mtimeMs: st?.mtimeMs ?? 0 };
    }),
  );
  remainingWithStats.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const orderedDirs = [
    ...priorityDirs,
    ...remainingWithStats.map((d) => d.name),
  ].slice(0, Math.max(MAX_SCAN_DIRS, priorityDirs.length));

  const results: ClaudeDiskSession[] = [];
  for (const dirName of orderedDirs) {
    const absDir = join(projectsRoot, dirName);
    const files = await readdir(absDir, { withFileTypes: true }).catch(() => []);
    const jsonlFiles = files.filter((f) => f.isFile() && f.name.endsWith('.jsonl') && !f.name.startsWith('agent-'));

    const withStats = await Promise.all(
      jsonlFiles.map(async (f) => {
        const fp = join(absDir, f.name);
        const st = await stat(fp).catch(() => undefined);
        return st ? { name: f.name, filePath: fp, mtimeMs: st.mtimeMs, size: st.size } : undefined;
      }),
    );

    const sorted = withStats
      .filter((x): x is NonNullable<typeof x> => x !== undefined && x.size > 0)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_SESSIONS_PER_DIR);

    const fallbackCwd = priorityFallback.get(dirName);
    const summaries = await mapWithConcurrency(sorted, SUMMARY_READ_CONCURRENCY, async (entry) => ({
      entry,
      meta: await readSessionSummary(entry.filePath, entry.mtimeMs, entry.size, fallbackCwd),
    }));
    for (const { entry, meta } of summaries) {
      if (!meta) continue;
      results.push({
        id: basename(entry.name, '.jsonl'),
        filePath: entry.filePath,
        cwd: meta.cwd,
        updatedAt: Math.round(entry.mtimeMs),
        ...(meta.title ? { title: meta.title } : {}),
      });
    }
  }

  return results.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 读取单个 `.jsonl` 会话文件的所有记录（用于打开历史会话回放）。 */
export async function readClaudeSessionEvents(filePath: string): Promise<Record<string, unknown>[]> {
  const raw = await readFile(filePath, 'utf8').catch(() => '');
  if (!raw.trim()) return [];
  const out: Record<string, unknown>[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push(parsed as Record<string, unknown>);
      }
    } catch {
      // 忽略写入中断的残行
    }
  }
  return out;
}

/** 根据 sessionId 查找对应的 `.jsonl` 文件路径。 */
export async function findClaudeSessionFile(
  sessionId: string,
  workspacePath: string,
  claudeConfigDir = resolveClaudeConfigDir(),
): Promise<string | undefined> {
  const direct = join(claudeConfigDir, 'projects', encodeClaudeProjectDir(workspacePath), `${sessionId}.jsonl`);
  const directStat = await stat(direct).catch(() => undefined);
  if (directStat?.isFile()) return direct;

  const projectsRoot = join(claudeConfigDir, 'projects');
  const dirs = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const candidate = join(projectsRoot, d.name, `${sessionId}.jsonl`);
    const st = await stat(candidate).catch(() => undefined);
    if (st?.isFile()) return candidate;
  }
  return undefined;
}

async function readSessionSummary(
  filePath: string,
  mtimeMs: number,
  size: number,
  fallbackCwd?: string,
): Promise<{ readonly cwd: string; readonly title?: string } | undefined> {
  const cached = getCachedSummary(filePath, mtimeMs, size);
  let raw: CachedClaudeSummary['summary'];
  if (cached) {
    raw = cached.summary;
  } else {
    const parsed = await parseSessionSummary(filePath, size);
    if (!parsed.ok) return undefined;
    raw = parsed.summary;
    setCachedSummary(filePath, mtimeMs, size, raw);
  }
  if (!raw || !raw.hasContent) return undefined;
  const cwd = raw.cwd ?? fallbackCwd;
  if (!cwd) return undefined;
  return { cwd, ...(raw.title ? { title: raw.title } : {}) };
}

async function parseSessionSummary(
  filePath: string,
  size: number,
): Promise<{ readonly ok: true; readonly summary: CachedClaudeSummary['summary'] } | { readonly ok: false }> {
  const slices = await readHeadTailLines(filePath, size);
  if (!slices.ok) return { ok: false };

  let cwd: string | undefined;
  let customTitle: string | undefined;
  let summaryTitle: string | undefined;
  let firstPrompt: string | undefined;
  let hasConversation = false;

  const headLines = slices.head;
  const limit = Math.min(headLines.length, 60);
  for (let i = 0; i < limit; i++) {
    const trimmed = headLines[i]?.trim();
    if (!trimmed) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!cwd && typeof rec.cwd === 'string' && rec.cwd.trim()) {
      cwd = resolve(rec.cwd.trim());
    }
    if (rec.isSidechain === true) return { ok: true, summary: undefined };

    if (rec.type === 'custom-title' && typeof rec.customTitle === 'string' && rec.customTitle.trim()) {
      customTitle = rec.customTitle.trim();
    } else if (rec.type === 'summary' && typeof rec.summary === 'string' && rec.summary.trim()) {
      summaryTitle = rec.summary.trim();
    } else if (
      rec.type === 'user' &&
      rec.isMeta !== true &&
      rec.isCompactSummary !== true &&
      rec.isVisibleInTranscriptOnly !== true
    ) {
      const promptText = extractUserPromptTitle(rec.message);
      if (promptText) {
        hasConversation = true;
        if (!firstPrompt) firstPrompt = promptText;
      }
    } else if (rec.type === 'assistant') {
      hasConversation = true;
    }
  }

  // 若末尾被重命名（custom-title 追加在文件尾部），或头部因超大首条消息未命中对话/cwd，额外扫尾部最后 30 行
  const tailLines =
    slices.tail.length > 0
      ? slices.tail.slice(-30)
      : headLines.length > limit
        ? headLines.slice(Math.max(limit, headLines.length - 30))
        : [];
  const needFallbackFromTail = !hasConversation || !cwd;
  for (let i = 0; i < tailLines.length; i++) {
    const trimmed = tailLines[i]?.trim();
    if (!trimmed) continue;
    if (!needFallbackFromTail && !trimmed.includes('custom-title')) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!cwd && typeof rec.cwd === 'string' && rec.cwd.trim()) {
      cwd = resolve(rec.cwd.trim());
    }
    if (rec.type === 'custom-title' && typeof rec.customTitle === 'string' && rec.customTitle.trim()) {
      customTitle = rec.customTitle.trim();
    } else if (needFallbackFromTail) {
      if (rec.type === 'summary' && typeof rec.summary === 'string' && rec.summary.trim()) {
        if (!summaryTitle) summaryTitle = rec.summary.trim();
      } else if (
        rec.type === 'user' &&
        rec.isMeta !== true &&
        rec.isCompactSummary !== true &&
        rec.isVisibleInTranscriptOnly !== true
      ) {
        const promptText = extractUserPromptTitle(rec.message);
        if (promptText) {
          hasConversation = true;
          if (!firstPrompt) firstPrompt = promptText;
        }
      } else if (rec.type === 'assistant') {
        hasConversation = true;
      }
    }
  }

  const hasContent = hasConversation || Boolean(summaryTitle) || Boolean(customTitle);
  if (!hasContent) return { ok: true, summary: { hasContent: false } };
  const rawTitle = customTitle ?? summaryTitle ?? firstPrompt;
  const title = rawTitle ? rawTitle.replace(/\s+/gu, ' ').trim().slice(0, MAX_TITLE_CHARS) : undefined;
  return { ok: true, summary: { ...(cwd ? { cwd } : {}), ...(title ? { title } : {}), hasContent: true } };
}

function extractUserPromptTitle(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const msg = message as { content?: unknown };
  let text = '';
  if (typeof msg.content === 'string') {
    text = msg.content;
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content as Record<string, unknown>[]) {
      if (part?.type === 'tool_result') return undefined;
      if (part?.type === 'text' && typeof part.text === 'string') {
        text += `${part.text}\n`;
      }
    }
  }
  const cleaned = cleanReplayUserText(
    text
      .replace(/<harness-deck-context>[\s\S]*?<\/harness-deck-context>/gu, '')
      .replace(/<ide_context>[\s\S]*?<\/ide_context>/gu, ''),
  );
  return cleaned || undefined;
}
