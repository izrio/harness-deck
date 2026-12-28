import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSearchIndex,
  updateIndexedEntry,
} from '../src/memory/MemorySearch.ts';
import {
  buildBuiltinMemoryMcpConfig,
  BUILTIN_MEMORY_MCP_ID,
  BUILTIN_MEMORY_MCP_NAME,
  computeTextSimilarity,
  ensureMemoryMcpBridgeScript,
  MAX_MEMORY_CONTENT_CHARS,
  MAX_MEMORY_TAGS,
  MemoryMcpServer,
  MemoryStore,
  normalizeProjectPath,
  normalizeTags,
  tokenizeMixed,
  type MemoryMcpRequestContext,
} from '../src/memory/index.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'halo-memory-test-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function rpcCall(
  url: string,
  token: string,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

function parseToolText(rpcJson: Record<string, unknown>): {
  isError: boolean;
  text: string;
  parsed?: Record<string, unknown>;
} {
  const result = rpcJson.result as { isError?: boolean; content?: Array<{ text?: string }> };
  const text = result?.content?.[0]?.text ?? '';
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = undefined;
  }
  return { isError: Boolean(result?.isError), text, parsed };
}

describe('MemorySearch helpers', () => {
  it('normalizes Windows and POSIX project paths consistently', () => {
    expect(normalizeProjectPath('C:\\Users\\Dev\\Project\\')).toBe('c:/Users/Dev/Project');
    expect(normalizeProjectPath('/home/dev/repo///')).toBe('/home/dev/repo');
    expect(normalizeProjectPath('   ')).toBeUndefined();
    expect(normalizeProjectPath('/')).toBe('/');
    expect(normalizeProjectPath('D:\\')).toBe('d:/');
  });

  it('normalizes tags to lowercase, deduplicated, and capped at 12', () => {
    const raw = [
      ' TypeScript ',
      'typescript',
      'React Native',
      '',
      ...Array.from({ length: 15 }, (_, idx) => `tag-${idx}`),
    ];
    const tags = normalizeTags(raw);
    expect(tags.length).toBe(MAX_MEMORY_TAGS);
    expect(tags[0]).toBe('typescript');
    expect(tags[1]).toBe('react-native');
    expect(new Set(tags).size).toBe(tags.length);
  });

  it('tokenizes mixed English and Chinese text with CJK bigrams', () => {
    const tokens = tokenizeMixed('The Halo 长期记忆引擎 uses BM25');
    expect(tokens).toContain('halo');
    expect(tokens).toContain('bm25');
    expect(tokens).toContain('长期');
    expect(tokens).toContain('记忆');
    expect(tokens).toContain('引擎');
    expect(tokens).not.toContain('the');
  });

  it('detects high text similarity for duplicate memories', () => {
    const sim = computeTextSimilarity(
      'Always use pnpm instead of npm in this monorepo',
      'always use pnpm instead of npm in this monorepo.',
    );
    expect(sim).toBeGreaterThanOrEqual(0.95);
    const lowSim = computeTextSimilarity('Use PostgreSQL for billing', 'Prefer dark mode theme');
    expect(lowSim).toBeLessThan(0.2);
  });
});

describe('MemoryStore CRUD & atomic persistence', () => {
  it('supports add, get, list, update, remove, clear, stats, and exportMarkdown', async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, 'memory.json');
    let clock = 1_700_000_000_000;
    const store = new MemoryStore({ filePath, now: () => ++clock, persistDebounceMs: 20 });
    const listener = vi.fn();
    const unsub = store.onChange(listener);

    const g1 = store.add({
      content: 'Prefer concise TypeScript code with strict types.',
      scope: 'global',
      importance: 0.9,
      tags: ['TypeScript', 'Style'],
      source: 'manual',
    });
    const p1 = store.add({
      content: 'Run pnpm typecheck before pushing changes.',
      scope: 'project',
      projectPath: '/workspace/halo/',
      importance: 0.8,
      durability: 'permanent',
      tags: ['ci'],
      source: 'chat',
    });
    const p2 = store.add({
      content: 'Temporary debug note about port 5173.',
      scope: 'project',
      projectPath: '/workspace/other',
      importance: 0.3,
      durability: 'temporary',
      source: 'auto',
    });

    expect(store.get(g1.id)?.content).toContain('TypeScript');
    expect(store.list({ scope: 'global' }).map((e) => e.id)).toEqual([g1.id]);
    expect(store.list({ scope: 'project', projectPath: '/workspace/halo' }).map((e) => e.id)).toEqual([p1.id]);
    expect(store.list({ tag: 'style' }).map((e) => e.id)).toEqual([g1.id]);
    expect(store.list({ scope: 'project', includeAllProjects: true }).length).toBe(2);

    const updated = store.update(g1.id, { importance: 1.5, tags: ['ts', 'strict'] });
    expect(updated?.importance).toBe(1);
    expect(updated?.tags).toEqual(['ts', 'strict']);

    // 将 project 条目切换为 global 时自动移除 projectPath
    const promoted = store.update(p2.id, { scope: 'global' });
    expect(promoted?.scope).toBe('global');
    expect(promoted?.projectPath).toBeUndefined();

    const stats = store.getStats();
    expect(stats.total).toBe(3);
    expect(stats.globalCount).toBe(2);
    expect(stats.projectCount).toBe(1);
    expect(stats.permanentCount).toBe(2);
    expect(stats.temporaryCount).toBe(1);
    expect(stats.projectCounts['/workspace/halo']).toBe(1);

    const md = store.exportMarkdown();
    expect(md).toContain('## Global Memories');
    expect(md).toContain('## Project: /workspace/halo');
    expect(md).toContain('pnpm typecheck');

    expect(store.remove(p2.id)).toBe(true);
    expect(store.remove('mem_nonexistent')).toBe(false);
    expect(store.clear({ scope: 'project', projectPath: '/workspace/halo' })).toBe(1);
    expect(store.getStats().total).toBe(1);

    unsub();
    const beforeUnsubCount = listener.mock.calls.length;
    store.clear();
    expect(listener.mock.calls.length).toBe(beforeUnsubCount);

    await store.flush();
    store.dispose();
  });

  it('persists atomically without leftover tmp files and reloads cleanly', async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, 'nested', 'memories.json');
    const store1 = new MemoryStore({ filePath, persistDebounceMs: 500 });

    const longText = 'x'.repeat(MAX_MEMORY_CONTENT_CHARS + 500);
    const saved = store1.add({ content: longText, scope: 'global', tags: ['cap'] });
    expect(saved.content.length).toBe(MAX_MEMORY_CONTENT_CHARS);

    store1.add({ content: '支持 WSL2 NAT 与 Mirrored 代理回退', scope: 'project', projectPath: '/repo/halo' });
    // 并发触发多次 flush 验证写队列串行化无撕裂
    await Promise.all([store1.flush(), store1.flush(), store1.flush()]);

    const files = await readdir(join(dir, 'nested'));
    expect(files).toEqual(['memories.json']);

    const store2 = new MemoryStore({ filePath });
    await store2.load();
    expect(store2.getStats().total).toBe(2);
    expect(store2.get(saved.id)?.content.length).toBe(MAX_MEMORY_CONTENT_CHARS);
    expect(store2.list({ projectPath: '/repo/halo', scope: 'project' })[0]?.content).toContain('WSL2');
  });

  it('recovers gracefully from corrupt JSON file on load', async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, 'corrupt.json');
    await writeFile(filePath, '{ not valid json', 'utf8');
    const log = vi.fn();
    const store = new MemoryStore({ filePath, log });
    await store.load();
    expect(store.getStats().total).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('preserves concurrent add() and flush() during cold-start load() without losing history', async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, 'race.json');

    const seed = new MemoryStore({ filePath, persistDebounceMs: 500 });
    const old1 = seed.add({ content: 'Historical memory 1: use pnpm workspace', scope: 'global' });
    const old2 = seed.add({ content: 'Historical memory 2: keep icons offline', scope: 'global' });
    await seed.flush();
    seed.dispose();

    const store = new MemoryStore({ filePath, persistDebounceMs: 500 });
    const loadP = store.load();
    const loadP2 = store.load();
    expect(loadP2).toBeDefined();
    const added = store.add({ content: 'New memory added during cold-start load', scope: 'global' });
    const flushP = store.flush();

    await Promise.all([loadP, loadP2, flushP]);
    expect(store.getStats().total).toBe(3);
    expect(store.get(old1.id)?.content).toBe(old1.content);
    expect(store.get(old2.id)?.content).toBe(old2.content);
    expect(store.get(added.id)?.content).toBe(added.content);
    store.dispose();

    const verify = new MemoryStore({ filePath });
    await verify.load();
    expect(verify.getStats().total).toBe(3);
    expect(verify.get(old1.id)?.content).toBe(old1.content);
    expect(verify.get(old2.id)?.content).toBe(old2.content);
    expect(verify.get(added.id)?.content).toBe(added.content);
    verify.dispose();
  });

  it('preserves add() during load() on ENOENT, corrupt JSON, and persistDebounceMs=0 without deadlocking', async () => {
    const dir = await makeTempDir();
    const missingPath = join(dir, 'missing.json');
    const storeMissing = new MemoryStore({ filePath: missingPath, persistDebounceMs: 0 });
    const loadMissing = storeMissing.load();
    const addedMissing = storeMissing.add({ content: 'Added while missing file loads', scope: 'global' });
    await Promise.all([loadMissing, storeMissing.flush()]);
    expect(storeMissing.get(addedMissing.id)?.content).toBe(addedMissing.content);
    storeMissing.dispose();

    const corruptPath = join(dir, 'corrupt-race.json');
    await writeFile(corruptPath, '{ broken json', 'utf8');
    const log = vi.fn();
    const storeCorrupt = new MemoryStore({ filePath: corruptPath, persistDebounceMs: 0, log });
    const loadCorrupt = storeCorrupt.load();
    const addedCorrupt = storeCorrupt.add({ content: 'Added while corrupt file loads', scope: 'global' });
    await Promise.all([loadCorrupt, storeCorrupt.flush()]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(storeCorrupt.get(addedCorrupt.id)?.content).toBe(addedCorrupt.content);
    storeCorrupt.dispose();

    const verify = new MemoryStore({ filePath: corruptPath });
    await verify.load();
    expect(verify.getStats().total).toBe(1);
    expect(verify.get(addedCorrupt.id)?.content).toBe(addedCorrupt.content);
    verify.dispose();
  });

  it('enforces capacity cap by evicting low-importance temporary stale entries first', () => {
    let clock = 1_700_000_000_000;
    const store = new MemoryStore({
      filePath: join(tmpdir(), `mem-cap-${Date.now()}.json`),
      maxMemories: 3,
      now: () => clock,
      persistDebounceMs: 10_000,
    });

    const keepPerm = store.add({
      content: 'Permanent architecture rule',
      importance: 0.4,
      durability: 'permanent',
    });
    clock += 1000;
    const victimTemp = store.add({
      content: 'Old low importance temporary note',
      importance: 0.2,
      durability: 'temporary',
    });
    clock += 1000;
    const keepHighTemp = store.add({
      content: 'Recent higher importance temporary note',
      importance: 0.9,
      durability: 'temporary',
    });
    clock += 1000;
    const newestPerm = store.add({
      content: 'Newest permanent decision',
      importance: 0.8,
      durability: 'permanent',
    });

    expect(store.getStats().total).toBe(3);
    expect(store.get(victimTemp.id)).toBeUndefined();
    expect(store.get(keepPerm.id)).toBeDefined();
    expect(store.get(keepHighTemp.id)).toBeDefined();
    expect(store.get(newestPerm.id)).toBeDefined();
    store.dispose();
  });
});

describe('MemoryStore retrieval, scoring, decay & incognito', () => {
  it('ranks mixed Chinese + English queries accurately and boosts matching project scope', () => {
    const now = 1_700_000_000_000;
    const store = new MemoryStore({
      filePath: join(tmpdir(), `mem-search-${Date.now()}.json`),
      now: () => now,
      persistDebounceMs: 10_000,
    });

    const globalEntry = store.add({
      content: '默认使用 pnpm 运行测试与构建',
      scope: 'global',
      importance: 0.7,
      tags: ['workflow'],
    });
    const projAEntry = store.add({
      content: '默认使用 pnpm 运行测试与构建',
      scope: 'project',
      projectPath: '/projects/alpha',
      importance: 0.7,
      tags: ['workflow'],
    });
    const projBEntry = store.add({
      content: '项目 Beta 使用 yarn workspace 运行测试与构建',
      scope: 'project',
      projectPath: '/projects/beta',
      importance: 0.9,
      tags: ['workflow'],
    });
    store.add({
      content: 'Use dark slate theme with subtle shadows',
      scope: 'global',
      importance: 0.8,
    });

    const hits = store.search('pnpm 测试构建', { projectPath: '/projects/alpha/' });
    expect(hits.length).toBe(2);
    // 同等相关性下 project 作用域优先于 global，且不泄露 beta 项目条目
    expect(hits[0]?.entry.id).toBe(projAEntry.id);
    expect(hits[1]?.entry.id).toBe(globalEntry.id);
    expect(hits.some((h) => h.entry.id === projBEntry.id)).toBe(false);

    // 命中后累加 accessCount
    expect(store.get(projAEntry.id)?.accessCount).toBe(1);
    expect(store.get(globalEntry.id)?.accessCount).toBe(1);
    expect(store.get(projBEntry.id)?.accessCount).toBe(0);
    store.dispose();
  });

  it('updates accessCount/lastAccessedAt in-place without rebuilding the BM25 searchIndex across repeated searches', () => {
    const dayMs = 86_400_000;
    let clock = 1_700_000_000_000;
    const store = new MemoryStore({
      filePath: join(tmpdir(), `mem-index-reuse-${Date.now()}.json`),
      maxMemories: 2000,
      now: () => clock,
      persistDebounceMs: 10_000,
    });

    const target = store.add({
      content: 'Use BM25 inverted index in-place metadata updates for fast retrieval',
      scope: 'global',
      durability: 'temporary',
      importance: 0.7,
      tags: ['perf', 'bm25'],
    });
    for (let i = 0; i < 400; i++) {
      store.add({
        content: `Background note ${i} about typescript modules, routing, and formatting`,
        scope: 'global',
        importance: 0.4,
      });
    }

    const getInternalIndex = () => (store as unknown as { searchIndex?: ReturnType<typeof buildSearchIndex> }).searchIndex;

    const firstHits = store.search('BM25 inverted index', { recordAccess: true });
    expect(firstHits[0]?.entry.id).toBe(target.id);
    const indexAfterFirst = getInternalIndex();
    expect(indexAfterFirst).toBeDefined();
    expect(store.get(target.id)?.accessCount).toBe(1);
    const firstAccessTs = clock;

    // 推进 10 天后再次检索，应复用同一索引对象引用并原地更新 accessCount/lastAccessedAt
    clock += 10 * dayMs;
    const secondHits = store.search('BM25 inverted index', { recordAccess: true });
    expect(secondHits[0]?.entry.id).toBe(target.id);
    expect(getInternalIndex()).toBe(indexAfterFirst);
    expect(store.get(target.id)?.accessCount).toBe(2);
    expect(store.get(target.id)?.lastAccessedAt).toBe(clock);

    // 再推进 10 天：若索引内 lastAccessedAt 已原地刷新，衰减应以 secondHits 时刻为准而非 firstAccessTs
    clock += 10 * dayMs;
    const thirdHits = store.search('BM25 inverted index', { recordAccess: true });
    expect(thirdHits[0]?.entry.id).toBe(target.id);
    expect(getInternalIndex()).toBe(indexAfterFirst);
    expect(store.get(target.id)?.accessCount).toBe(3);
    // 10 天衰减因子 = 0.5^(10/14) ≈ 0.61，20 天 ≈ 0.37；用分数比值断言 lastAccessedAt 已生效
    expect(thirdHits[0]!.score).toBeGreaterThan(firstHits[0]!.score * 0.5);
    expect(store.get(target.id)?.lastAccessedAt).toBeGreaterThan(firstAccessTs);

    // 高频连续检索性能回归保护（不重建索引应远低于重建开销）
    const started = performance.now();
    for (let i = 0; i < 40; i++) {
      store.search('BM25 inverted index', { recordAccess: true });
    }
    const elapsedMs = performance.now() - started;
    expect(getInternalIndex()).toBe(indexAfterFirst);
    expect(store.get(target.id)?.accessCount).toBe(43);
    expect(elapsedMs).toBeLessThan(1500);

    // 直接验证 updateIndexedEntry 返回语义
    expect(updateIndexedEntry(indexAfterFirst!, { ...target, accessCount: 99 })).toBe(true);
    expect(updateIndexedEntry(indexAfterFirst!, { ...target, id: 'mem_missing' })).toBe(false);
    store.dispose();
  });

  it('fuses embedding cosine similarity when entry and query provide embeddings', () => {
    const store = new MemoryStore({
      filePath: join(tmpdir(), `mem-emb-${Date.now()}.json`),
      persistDebounceMs: 10_000,
    });

    const semanticHit = store.add({
      content: 'Prefer concise commit summaries',
      embedding: [0.95, 0.05, 0],
    });
    store.add({
      content: 'Prefer concise database migrations',
      embedding: [0.05, 0.95, 0],
    });

    const hits = store.search('concise', { queryEmbedding: [1, 0, 0] });
    expect(hits[0]?.entry.id).toBe(semanticHit.id);
    expect(hits[0]?.embeddingScore).toBeGreaterThan(0.95);
    store.dispose();
  });

  it('applies time decay to temporary entries while permanent entries do not decay', () => {
    const dayMs = 86_400_000;
    const t0 = 1_700_000_000_000;
    let clock = t0;
    const store = new MemoryStore({
      filePath: join(tmpdir(), `mem-decay-${Date.now()}.json`),
      now: () => clock,
      persistDebounceMs: 10_000,
    });

    const temp = store.add({
      content: 'Temporary cache strategy uses Redis cluster',
      durability: 'temporary',
      importance: 0.7,
    });
    const perm = store.add({
      content: 'Permanent cache strategy uses Redis cluster',
      durability: 'permanent',
      importance: 0.7,
    });

    // 快进 42 天（3 个半衰期），临时条目显著衰减，永久条目保持不变
    clock = t0 + 42 * dayMs;
    const hits = store.search('Redis cluster cache strategy', { minScore: 0.01 });
    expect(hits[0]?.entry.id).toBe(perm.id);
    const permScore = hits.find((h) => h.entry.id === perm.id)!.score;
    const tempScore = hits.find((h) => h.entry.id === temp.id)!.score;
    expect(tempScore).toBeLessThan(permScore * 0.2);
    store.dispose();
  });

  it('strictly blocks search, accessCount mutation, add, and update in incognito mode', () => {
    const store = new MemoryStore({
      filePath: join(tmpdir(), `mem-incognito-${Date.now()}.json`),
      persistDebounceMs: 10_000,
    });

    const entry = store.add({ content: 'Secret architecture preference for Redis', scope: 'global' });
    const hits = store.search('Redis architecture', { incognito: true });
    expect(hits).toEqual([]);
    expect(store.get(entry.id)?.accessCount).toBe(0);
    expect(store.get(entry.id)?.lastAccessedAt).toBeUndefined();

    expect(() => store.add({ content: 'Should fail', incognito: true })).toThrow(/incognito/i);
    expect(() => store.update(entry.id, { content: 'Mutated', incognito: true })).toThrow(/incognito/i);
    expect(store.get(entry.id)?.content).toBe('Secret architecture preference for Redis');
    store.dispose();
  });

  it('tidy() merges duplicate entries and prunes expired low-frequency temporary items', () => {
    const dayMs = 86_400_000;
    const t0 = 1_700_000_000_000;
    let clock = t0;
    const store = new MemoryStore({
      filePath: join(tmpdir(), `mem-tidy-${Date.now()}.json`),
      now: () => clock,
      persistDebounceMs: 10_000,
    });

    const dupTemp = store.add({
      content: 'Always use strict TypeScript config in Halo',
      scope: 'global',
      importance: 0.9,
      durability: 'temporary',
      tags: ['ts', 'strict'],
    });
    const dupPerm = store.add({
      content: 'always use strict typescript config in halo.',
      scope: 'global',
      importance: 0.6,
      durability: 'permanent',
      tags: ['halo', 'ts'],
    });
    const expiredTemp = store.add({
      content: 'One-off temporary workaround for local build',
      scope: 'global',
      importance: 0.4,
      durability: 'temporary',
    });
    const protectedHighTemp = store.add({
      content: 'Critical temporary migration checklist',
      scope: 'global',
      importance: 0.9,
      durability: 'temporary',
    });
    const freshPerm = store.add({
      content: 'Use offline Iconify icons only',
      scope: 'global',
      importance: 0.8,
      durability: 'permanent',
    });

    // 访问 dupTemp 一次，确认合并后 accessCount 被保留累加
    store.search('strict typescript config', { recordAccess: true });

    clock = t0 + 45 * dayMs;
    const result = store.tidy({ now: clock, temporaryTtlDays: 30 });
    expect(result.mergedGroups).toBe(1);
    expect(result.mergedEntriesRemoved).toBe(1);
    expect(result.prunedExpired).toBe(1);
    expect(result.remaining).toBe(3);

    const survivor = store.get(dupPerm.id);
    expect(survivor).toBeDefined();
    expect(store.get(dupTemp.id)).toBeUndefined();
    expect(survivor?.durability).toBe('permanent');
    expect(survivor?.importance).toBe(0.9);
    expect(survivor?.tags).toEqual(expect.arrayContaining(['ts', 'strict', 'halo']));
    expect(survivor?.accessCount).toBeGreaterThanOrEqual(2);

    expect(store.get(expiredTemp.id)).toBeUndefined();
    expect(store.get(protectedHighTemp.id)).toBeDefined();
    expect(store.get(freshPerm.id)).toBeDefined();
    store.dispose();
  });
});

describe('MemoryMcpServer', () => {
  it('enforces auth, exposes 4 tools, supports E2E CRUD & respects incognito', async () => {
    const dir = await makeTempDir();
    const store = new MemoryStore({ filePath: join(dir, 'mcp-memory.json'), persistDebounceMs: 10 });
    let ctx: MemoryMcpRequestContext = { projectPath: '/workspace/halo', incognito: false };

    const server = new MemoryMcpServer({
      store,
      resolveContext: () => ctx,
      version: '0.1.0',
    });

    try {
      const url = await server.ensureStarted();
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

      // /health 免鉴权只读
      const healthRes = await fetch(url.replace('/mcp', '/health'));
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ ok: true, count: 0, enabled: true });

      // 缺少或错误 Bearer Token 均返回 401
      const unauth = await rpcCall(url, 'wrong-token', { jsonrpc: '2.0', id: 1, method: 'ping' });
      expect(unauth.status).toBe(401);

      // initialize & tools/list
      const init = await rpcCall(url, server.token, { jsonrpc: '2.0', id: 1, method: 'initialize' });
      expect((init.json.result as { serverInfo: { name: string } }).serverInfo.name).toBe(BUILTIN_MEMORY_MCP_NAME);

      const listTools = await rpcCall(url, server.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const toolNames = ((listTools.json.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
      expect(toolNames).toEqual(['memory_search', 'memory_save', 'memory_list', 'memory_delete']);

      // memory_save (project scope defaults to active projectPath)
      const saveRes = await rpcCall(url, server.token, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'memory_save',
          arguments: {
            content: 'Halo uses shadcn-ui and beautifului exclusively for webview components.',
            importance: 0.9,
            tags: ['UI', 'Rules'],
          },
        },
      });
      const saved = parseToolText(saveRes.json);
      expect(saved.isError).toBe(false);
      const savedId = String(saved.parsed?.id);
      expect(saved.parsed?.scope).toBe('project');
      expect(saved.parsed?.projectPath).toBe('/workspace/halo');

      // memory_search
      const searchRes = await rpcCall(url, server.token, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'memory_search',
          arguments: { query: 'shadcn-ui webview components' },
        },
      });
      const searchOut = parseToolText(searchRes.json);
      expect(searchOut.isError).toBe(false);
      expect(searchOut.parsed?.count).toBe(1);
      expect(store.get(savedId)?.accessCount).toBe(1);

      // memory_list
      const listRes = await rpcCall(url, server.token, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'memory_list', arguments: { tag: 'ui' } },
      });
      const listOut = parseToolText(listRes.json);
      expect(listOut.parsed?.count).toBe(1);

      // 无痕模式（宿主上下文）：拦截读写且不修改 accessCount
      ctx = { projectPath: '/workspace/halo', incognito: true };
      const incSearch = parseToolText(
        (
          await rpcCall(url, server.token, {
            jsonrpc: '2.0',
            id: 6,
            method: 'tools/call',
            params: { name: 'memory_search', arguments: { query: 'shadcn-ui' } },
          })
        ).json,
      );
      expect(incSearch.isError).toBe(false);
      expect(incSearch.text.toLowerCase()).toContain('incognito');
      expect(store.get(savedId)?.accessCount).toBe(1);

      const incSave = parseToolText(
        (
          await rpcCall(url, server.token, {
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/call',
            params: { name: 'memory_save', arguments: { content: 'Must be rejected' } },
          })
        ).json,
      );
      expect(incSave.isError).toBe(true);
      expect(incSave.text.toLowerCase()).toContain('incognito');

      const incDelete = parseToolText(
        (
          await rpcCall(url, server.token, {
            jsonrpc: '2.0',
            id: 8,
            method: 'tools/call',
            params: { name: 'memory_delete', arguments: { id: savedId } },
          })
        ).json,
      );
      expect(incDelete.isError).toBe(true);
      expect(store.get(savedId)).toBeDefined();

      // 无痕模式（请求头 X-Halo-Incognito: 1）：即使宿主上下文为 false 也强制拦截
      ctx = { projectPath: '/workspace/halo', incognito: false };
      const hdrIncSearch = parseToolText(
        (
          await rpcCall(
            url,
            server.token,
            {
              jsonrpc: '2.0',
              id: 9,
              method: 'tools/call',
              params: { name: 'memory_search', arguments: { query: 'shadcn-ui' } },
            },
            { 'X-Halo-Incognito': '1' },
          )
        ).json,
      );
      expect(hdrIncSearch.text.toLowerCase()).toContain('incognito');
      expect(store.get(savedId)?.accessCount).toBe(1);

      // 项目隔离：另一个项目无法删除 halo 项目的记忆
      ctx = { projectPath: '/workspace/other', incognito: false };
      const crossDel = parseToolText(
        (
          await rpcCall(url, server.token, {
            jsonrpc: '2.0',
            id: 10,
            method: 'tools/call',
            params: { name: 'memory_delete', arguments: { id: savedId } },
          })
        ).json,
      );
      expect(crossDel.isError).toBe(true);
      expect(store.get(savedId)).toBeDefined();

      // 回到原项目成功删除
      ctx = { projectPath: '/workspace/halo', incognito: false };
      const delOk = parseToolText(
        (
          await rpcCall(url, server.token, {
            jsonrpc: '2.0',
            id: 11,
            method: 'tools/call',
            params: { name: 'memory_delete', arguments: { id: savedId } },
          })
        ).json,
      );
      expect(delOk.isError).toBe(false);
      expect(delOk.parsed?.deleted).toBe(true);
      expect(store.get(savedId)).toBeUndefined();

      // bridge script 生成与配置构造
      const scriptPath = await ensureMemoryMcpBridgeScript(dir);
      const scriptContent = await readFile(scriptPath, 'utf8');
      expect(scriptContent).toContain('HALO_MEMORY_MCP_URL');
      expect(scriptContent).toContain('X-Halo-Incognito');

      const stdioCfg = buildBuiltinMemoryMcpConfig({
        mcpUrl: url,
        token: server.token,
        bridgeScriptPath: scriptPath,
        agents: ['claude', 'dsh'],
        callerBackendId: 'claude',
        sessionId: 's1',
        incognito: true,
      });
      expect(stdioCfg.id).toBe(BUILTIN_MEMORY_MCP_ID);
      expect(stdioCfg.transport).toBe('stdio');
      expect(stdioCfg.env?.HALO_MEMORY_INCOGNITO).toBe('1');

      const httpCfg = buildBuiltinMemoryMcpConfig({
        mcpUrl: url,
        token: server.token,
        agents: ['claude'],
      });
      expect(httpCfg.transport).toBe('http');
      expect(httpCfg.headers?.Authorization).toBe(`Bearer ${server.token}`);
    } finally {
      await server.stop();
      await store.flush();
      store.dispose();
    }
  });
});
