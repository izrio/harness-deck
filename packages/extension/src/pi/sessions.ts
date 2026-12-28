/**
 * Pi Coding Agent（`pi --mode rpc`）本地会话扫描与 JSONL 解析：
 * Pi 默认将会话树保存在 `~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<id>.jsonl`。
 */
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export interface PiDiskSession {
  readonly id: string;
  readonly sessionPath: string;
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

interface CachedPiSummary {
  readonly mtimeMs: number;
  readonly size: number;
  readonly summary: { readonly id: string; readonly cwd: string; readonly title?: string } | undefined;
}

const summaryCache = new Map<string, CachedPiSummary>();

function getCachedSummary(filePath: string, mtimeMs: number, size: number): CachedPiSummary | undefined {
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
  summary: CachedPiSummary['summary'],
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

export function resolvePiAgentDir(env?: Readonly<Record<string, string | undefined>>): string {
  const custom = env?.PI_CODING_AGENT_DIR?.trim() || process.env.PI_CODING_AGENT_DIR?.trim();
  if (custom) return resolve(custom);
  const home = env?.HOME ?? env?.USERPROFILE ?? homedir();
  return join(home, '.pi', 'agent');
}

/** 扫描当前工作区与其他最近项目的 Pi 历史 `.jsonl` 会话文件。 */
export async function scanPiSessions(
  workspacePath: string,
  piAgentDir = resolvePiAgentDir(),
  extraProjectPaths: readonly string[] = [],
): Promise<PiDiskSession[]> {
  const defaultAgentDir = join(homedir(), '.pi', 'agent');
  const roots = [
    join(piAgentDir, 'sessions'),
    ...(resolve(piAgentDir) !== resolve(defaultAgentDir) ? [join(defaultAgentDir, 'sessions')] : []),
  ];

  const byId = new Map<string, PiDiskSession>();
  const encodeHint = (p: string) => resolve(p).replace(/^[/\\]+/u, '').replace(/[^a-zA-Z0-9._-]+/gu, '-');
  const currentHint = encodeHint(workspacePath);
  const allHints = new Set<string>([currentHint]);
  for (const extra of extraProjectPaths) {
    const trimmed = extra.trim();
    if (trimmed) allHints.add(encodeHint(trimmed));
  }
  const matchesAnyHint = (dirName: string): boolean => {
    for (const h of allHints) {
      if (h && dirName.includes(h)) return true;
    }
    return false;
  };

  for (const sessionsRoot of roots) {
    const dirEntries = await readdir(sessionsRoot, { withFileTypes: true }).catch(() => []);
    const subdirs = dirEntries.filter((d) => d.isDirectory());

    const currentMatches = subdirs.filter((d) => currentHint && d.name.includes(currentHint));
    const extraMatches = subdirs.filter((d) => !(currentHint && d.name.includes(currentHint)) && matchesAnyHint(d.name));
    const prioritySet = new Set([...currentMatches, ...extraMatches].map((d) => d.name));
    const remaining = subdirs.filter((d) => !prioritySet.has(d.name));
    const remainingWithStats = await Promise.all(
      remaining.map(async (d) => {
        const st = await stat(join(sessionsRoot, d.name)).catch(() => undefined);
        return { entry: d, mtimeMs: st?.mtimeMs ?? 0 };
      }),
    );
    remainingWithStats.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const priorityDirs = [...currentMatches, ...extraMatches];
    const prioritized = [
      ...priorityDirs,
      ...remainingWithStats.map((x) => x.entry),
    ].slice(0, Math.max(MAX_SCAN_DIRS, priorityDirs.length));

    for (const sub of prioritized) {
      const absDir = join(sessionsRoot, sub.name);
      const files = await readdir(absDir, { withFileTypes: true }).catch(() => []);
      const jsonlFiles = files.filter((f) => f.isFile() && f.name.endsWith('.jsonl'));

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

      const summaries = await mapWithConcurrency(sorted, SUMMARY_READ_CONCURRENCY, async (entry) => ({
        entry,
        summary: await readPiSessionSummary(entry.filePath, entry.mtimeMs, entry.size),
      }));
      for (const { entry, summary } of summaries) {
        if (!summary || byId.has(summary.id)) continue;
        byId.set(summary.id, {
          id: summary.id,
          sessionPath: entry.filePath,
          cwd: summary.cwd,
          updatedAt: Math.round(entry.mtimeMs),
          ...(summary.title ? { title: summary.title } : {}),
        });
      }
    }
  }

  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 从磁盘 `.jsonl` 会话文件解析线性消息列表（当 RPC 进程忙于另一会话流式生成时直接预览历史标签页）。 */
export async function readPiSessionMessagesFromDisk(sessionPath: string): Promise<Record<string, unknown>[]> {
  const raw = await readFile(sessionPath, 'utf8').catch(() => '');
  if (!raw.trim()) return [];

  interface NodeEntry {
    readonly id?: string;
    readonly parentId?: string | null;
    readonly type?: string;
    readonly message?: Record<string, unknown>;
  }

  const nodes: NodeEntry[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as NodeEntry;
      if (obj && typeof obj === 'object' && obj.type !== 'session') {
        nodes.push(obj);
      }
    } catch {
      // 忽略残行
    }
  }
  if (nodes.length === 0) return [];

  // 若节点带 id / parentId，沿最后一个节点的父链回溯得到当前活跃分支；否则按顺序提取 message
  const byId = new Map<string, NodeEntry>();
  for (const n of nodes) {
    if (typeof n.id === 'string' && n.id) byId.set(n.id, n);
  }
  const last = nodes[nodes.length - 1];
  if (last?.id && byId.size > 0) {
    const chain: Record<string, unknown>[] = [];
    const visited = new Set<string>();
    let cur: NodeEntry | undefined = last;
    while (cur && cur.id && !visited.has(cur.id)) {
      visited.add(cur.id);
      if (cur.type === 'message' && cur.message) {
        chain.push(cur.message);
      }
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return chain.reverse();
  }

  return nodes.flatMap((n) => (n.type === 'message' && n.message ? [n.message] : []));
}

async function readPiSessionSummary(
  filePath: string,
  mtimeMs: number,
  size: number,
): Promise<{ readonly id: string; readonly cwd: string; readonly title?: string } | undefined> {
  const cached = getCachedSummary(filePath, mtimeMs, size);
  if (cached) return cached.summary;

  const slices = await readHeadTailLines(filePath, size);
  if (!slices.ok) {
    return undefined;
  }

  const headLines = slices.head;
  let id: string | undefined;
  let cwd: string | undefined;
  let explicitName: string | undefined;
  let firstPrompt: string | undefined;
  let hasMessages = false;

  const headLimit = Math.min(headLines.length, 50);
  for (let i = 0; i < headLimit; i++) {
    const trimmed = headLines[i]?.trim();
    if (!trimmed) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (rec.type === 'session') {
      if (typeof rec.id === 'string' && rec.id.trim()) id = rec.id.trim();
      if (typeof rec.cwd === 'string' && rec.cwd.trim()) cwd = resolve(rec.cwd.trim());
    } else if (rec.type === 'session_info' && typeof rec.name === 'string' && rec.name.trim()) {
      explicitName = rec.name.trim();
    } else if (rec.type === 'message' && rec.message && typeof rec.message === 'object') {
      const msg = rec.message as Record<string, unknown>;
      hasMessages = true;
      if (!firstPrompt && msg.role === 'user') {
        firstPrompt = extractPiUserText(msg.content);
      }
    }
  }

  const tailLines =
    slices.tail.length > 0
      ? slices.tail.slice(-30)
      : headLines.length > headLimit
        ? headLines.slice(Math.max(headLimit, headLines.length - 30))
        : [];
  const needFallbackFromTail = !hasMessages || !cwd;
  for (let i = 0; i < tailLines.length; i++) {
    const trimmed = tailLines[i]?.trim();
    if (!trimmed) continue;
    if (!needFallbackFromTail && !trimmed.includes('session_info')) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (rec.type === 'session_info' && typeof rec.name === 'string' && rec.name.trim()) {
      explicitName = rec.name.trim();
    } else if (needFallbackFromTail) {
      if (rec.type === 'session') {
        if (!id && typeof rec.id === 'string' && rec.id.trim()) id = rec.id.trim();
        if (!cwd && typeof rec.cwd === 'string' && rec.cwd.trim()) cwd = resolve(rec.cwd.trim());
      } else if (rec.type === 'message' && rec.message && typeof rec.message === 'object') {
        const msg = rec.message as Record<string, unknown>;
        hasMessages = true;
        if (!firstPrompt && msg.role === 'user') {
          firstPrompt = extractPiUserText(msg.content);
        }
      }
    }
  }

  if (!cwd || (!hasMessages && !explicitName)) {
    setCachedSummary(filePath, mtimeMs, size, undefined);
    return undefined;
  }
  const fallbackId = basename(filePath, '.jsonl');
  const rawTitle = explicitName ?? firstPrompt;
  const title = rawTitle ? rawTitle.replace(/\s+/gu, ' ').trim().slice(0, MAX_TITLE_CHARS) : undefined;
  const summary = {
    id: id ?? fallbackId,
    cwd,
    ...(title ? { title } : {}),
  };
  setCachedSummary(filePath, mtimeMs, size, summary);
  return summary;
}

function extractPiUserText(content: unknown): string | undefined {
  let raw = '';
  if (typeof content === 'string') {
    raw = content;
  } else if (Array.isArray(content)) {
    raw = (content as Record<string, unknown>[])
      .map((c) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  const cleaned = raw
    .replace(/<harness-deck-context>[\s\S]*?<\/harness-deck-context>/gu, '')
    .replace(/<available_skills>[\s\S]*?<\/available_skills>/gu, '')
    .trim();
  return cleaned || undefined;
}
