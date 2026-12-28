/**
 * CodeBuddy 本地历史会话扫描与读取：
 * CodeBuddy 将会话以 JSONL 保存在 `~/.codebuddy/projects/<encoded-cwd>/<sessionId>.jsonl`。
 */
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export interface CodebuddyDiskSession {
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

interface CachedCodebuddySummary {
  readonly mtimeMs: number;
  readonly size: number;
  readonly summary:
    | { readonly cwd?: string; readonly title?: string; readonly updatedAt?: number; readonly hasConversation: boolean }
    | undefined;
}

const summaryCache = new Map<string, CachedCodebuddySummary>();

function getCachedSummary(filePath: string, mtimeMs: number, size: number): CachedCodebuddySummary | undefined {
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
  summary: CachedCodebuddySummary['summary'],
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

/**
 * CodeBuddy 将工作区绝对路径编码为项目目录名：
 * 去除前导斜杠并将路径分隔符/冒号替换为 `-`（如 `/tmp/My_Proj.v2` -> `tmp-My_Proj.v2`）。
 */
export function encodeCodebuddyProjectDir(workspacePath: string): string {
  return resolve(workspacePath)
    .replace(/^[\\/]+/u, '')
    .replace(/[\\/:]+/gu, '-')
    .replace(/-+/gu, '-');
}

export function resolveCodebuddyConfigDir(env?: Readonly<Record<string, string | undefined>>): string {
  const custom = env?.CODEBUDDY_CONFIG_DIR?.trim() || process.env.CODEBUDDY_CONFIG_DIR?.trim();
  if (custom) return resolve(custom);
  const home = env?.HOME ?? env?.USERPROFILE ?? homedir();
  return join(home, '.codebuddy');
}

/** 扫描当前工作区及最近项目的 CodeBuddy 历史会话。 */
export async function scanCodebuddySessions(
  workspacePath: string,
  configDir = resolveCodebuddyConfigDir(),
  extraProjectPaths: readonly string[] = [],
): Promise<CodebuddyDiskSession[]> {
  const projectsRoot = join(configDir, 'projects');
  const encodedCurrent = encodeCodebuddyProjectDir(workspacePath);
  const priorityFallback = new Map<string, string>([[encodedCurrent, resolve(workspacePath)]]);
  for (const extra of extraProjectPaths) {
    const trimmed = extra.trim();
    if (!trimmed) continue;
    const encoded = encodeCodebuddyProjectDir(trimmed);
    if (!priorityFallback.has(encoded)) {
      priorityFallback.set(encoded, resolve(trimmed));
    }
  }

  const dirEntries = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
  const subdirs = dirEntries.filter((d) => d.isDirectory());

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

  const results: CodebuddyDiskSession[] = [];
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
        updatedAt: meta.updatedAt || Math.round(entry.mtimeMs),
        ...(meta.title ? { title: meta.title } : {}),
      });
    }
  }

  return results.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 查找指定会话 id 对应的 JSONL 文件（优先当前工作区，再遍历其它项目目录）。 */
export async function findCodebuddySessionFile(
  sessionId: string,
  workspacePath: string,
  configDir = resolveCodebuddyConfigDir(),
): Promise<string | undefined> {
  const safeName = `${sessionId}.jsonl`;
  const projectsRoot = join(configDir, 'projects');
  const primary = join(projectsRoot, encodeCodebuddyProjectDir(workspacePath), safeName);
  if (await stat(primary).then((s) => s.isFile()).catch(() => false)) {
    return primary;
  }
  const dirs = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const candidate = join(projectsRoot, d.name, safeName);
    if (await stat(candidate).then((s) => s.isFile()).catch(() => false)) {
      return candidate;
    }
  }
  return undefined;
}

/** 读取指定会话 JSONL 文件中的全部合法记录。 */
export async function readCodebuddySessionEvents(filePath: string): Promise<Record<string, unknown>[]> {
  const raw = await readFile(filePath, 'utf8').catch(() => '');
  if (!raw) return [];
  const records: Record<string, unknown>[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        records.push(parsed as Record<string, unknown>);
      }
    } catch {
      // 跳过残缺行
    }
  }
  return records;
}

async function readSessionSummary(
  filePath: string,
  mtimeMs: number,
  size: number,
  fallbackCwd?: string,
): Promise<{ readonly cwd: string; readonly title?: string; readonly updatedAt?: number } | undefined> {
  const cached = getCachedSummary(filePath, mtimeMs, size);
  let raw: CachedCodebuddySummary['summary'];
  if (cached) {
    raw = cached.summary;
  } else {
    const parsed = await parseSessionSummary(filePath, size);
    if (!parsed.ok) return undefined;
    raw = parsed.summary;
    setCachedSummary(filePath, mtimeMs, size, raw);
  }
  if (!raw || !raw.hasConversation) return undefined;
  const resolvedCwd = raw.cwd || fallbackCwd || '';
  if (!resolvedCwd) return undefined;
  return {
    cwd: resolvedCwd,
    ...(raw.title ? { title: raw.title } : {}),
    ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
  };
}

async function parseSessionSummary(
  filePath: string,
  size: number,
): Promise<{ readonly ok: true; readonly summary: CachedCodebuddySummary['summary'] } | { readonly ok: false }> {
  const slices = await readHeadTailLines(filePath, size);
  if (!slices.ok) return { ok: false };

  let cwd = '';
  let title: string | undefined;
  let customTitle: string | undefined;
  let summaryTitle: string | undefined;
  let updatedAt: number | undefined;
  let hasConversation = false;

  const headLines = slices.head;
  const headLimit = Math.min(headLines.length, 60);
  const scanLine = (line: string | undefined, isTail: boolean): void => {
    const trimmed = line?.trim();
    if (!trimmed) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!cwd && typeof obj.cwd === 'string' && obj.cwd.trim()) {
      cwd = obj.cwd.trim();
    }
    if (typeof obj.timestamp === 'number' && Number.isFinite(obj.timestamp) && obj.timestamp > 0) {
      updatedAt = obj.timestamp;
    } else if (typeof obj.timestamp === 'string') {
      const ts = Date.parse(obj.timestamp);
      if (Number.isFinite(ts) && ts > 0) updatedAt = ts;
    }

    const type = typeof obj.type === 'string' ? obj.type : '';
    if (type === 'custom-title' && typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
      customTitle = obj.customTitle.trim();
      return;
    }
    if (type === 'summary' && typeof obj.summary === 'string' && obj.summary.trim()) {
      summaryTitle = obj.summary.trim();
      return;
    }
    if (isTail && hasConversation) return;

    if (type === 'message') {
      const role = typeof obj.role === 'string' ? obj.role : '';
      const providerData =
        obj.providerData && typeof obj.providerData === 'object'
          ? (obj.providerData as Record<string, unknown>)
          : undefined;
      if (providerData?.isMeta === true || providerData?.skipRun === true) return;
      if (role === 'user' || role === 'assistant') {
        hasConversation = true;
      }
      if (!isTail && role === 'user' && !title) {
        const extracted = extractTextContent(obj.content);
        if (extracted) title = cleanTitle(extracted);
      }
      return;
    }

    if (type === 'function_call' || type === 'assistant') {
      hasConversation = true;
    } else if (type === 'user' && obj.isMeta !== true) {
      hasConversation = true;
      if (!isTail && !title) {
        const msg = obj.message && typeof obj.message === 'object' ? (obj.message as Record<string, unknown>) : obj;
        const extracted = extractTextContent(msg.content);
        if (extracted) title = cleanTitle(extracted);
      }
    }
  };

  for (let i = 0; i < headLimit; i++) {
    scanLine(headLines[i], false);
  }

  const tailLines =
    slices.tail.length > 0
      ? slices.tail.slice(-30)
      : headLines.length > headLimit
        ? headLines.slice(Math.max(headLimit, headLines.length - 30))
        : [];
  for (let i = 0; i < tailLines.length; i++) {
    scanLine(tailLines[i], true);
  }

  if (!hasConversation) return { ok: true, summary: { hasConversation: false } };
  const finalTitle = customTitle ?? summaryTitle ?? title;
  return {
    ok: true,
    summary: {
      ...(cwd ? { cwd } : {}),
      ...(finalTitle ? { title: finalTitle.slice(0, MAX_TITLE_CHARS) } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      hasConversation: true,
    },
  };
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content as Record<string, unknown>[]) {
      if ((block?.type === 'input_text' || block?.type === 'text') && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function cleanTitle(raw: string): string | undefined {
  const cleaned = raw
    .replace(/<system-reminder[\s\S]*?<\/system-reminder>/gu, '')
    .replace(/<available_skills>[\s\S]*?<\/available_skills>/gu, '')
    .replace(/<context>[\s\S]*?<\/context>/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, MAX_TITLE_CHARS);
}
