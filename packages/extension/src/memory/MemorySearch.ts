/**
 * 跨底层共享的本地记忆检索引擎（MemorySearch）：
 * - 零外网、零原生二进制依赖，支持中英文混合分词（ASCII 词元 + CJK 二元组/单字）与归一化 BM25 离线打分；
 * - 预留可选向量 `embedding` 余弦相似度融合；
 * - 结合 `importance`、项目作用域加权与时间衰减（`temporary` 随时间衰减，`permanent` 不衰减）；
 * - 严格尊重 `incognito` 无痕模式：直接返回空数组且调用方不会累加 `accessCount`；
 * - 提供 `findDuplicatesAndPruneCandidates` 支持一键 Tidy（合并重复记忆、清理过期低频临时条目）。
 */

export type MemoryScope = 'global' | 'project';
export type MemoryDurability = 'permanent' | 'temporary';
export type MemorySource = 'manual' | 'chat' | 'auto';

export const MAX_MEMORY_TAGS = 12;
export const DEFAULT_MAX_RETRIEVED = 8;
export const DEFAULT_MIN_SCORE = 0.25;
export const DEFAULT_TEMPORARY_HALF_LIFE_DAYS = 14;
export const DEFAULT_TEMPORARY_TTL_DAYS = 30;
export const DEFAULT_DUPLICATE_THRESHOLD = 0.85;

const MS_PER_DAY = 86_400_000;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

const ASCII_STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'to',
  'of',
  'in',
  'on',
  'at',
  'for',
  'with',
  'and',
  'or',
  'as',
  'by',
  'it',
  'its',
  'this',
  'that',
  'these',
  'those',
  'from',
  'do',
  'does',
  'did',
  'have',
  'has',
  'had',
  'will',
  'would',
  'can',
  'could',
  'should',
  'not',
  'no',
  'we',
  'you',
  'he',
  'she',
  'they',
  'me',
  'my',
  'our',
  'your',
  'their',
]);

const CJK_STOPWORDS = new Set([
  '的',
  '了',
  '是',
  '在',
  '和',
  '与',
  '或',
  '有',
  '也',
  '都',
  '就',
  '很',
  '把',
  '被',
  '给',
  '让',
  '对',
  '从',
  '到',
  '为',
  '以',
  '之',
  '其',
  '这',
  '那',
  '个',
  '们',
  '着',
  '过',
  '吗',
  '呢',
  '啊',
  '吧',
  '呀',
  '哦',
  '嗯',
  '所',
  '而',
  '但',
  '并',
  '及',
  '等',
]);

export interface MemoryEntry {
  readonly id: string;
  readonly content: string;
  readonly scope: MemoryScope;
  readonly projectPath?: string;
  readonly importance: number;
  readonly durability: MemoryDurability;
  readonly tags: readonly string[];
  readonly source: MemorySource;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastAccessedAt?: number;
  readonly accessCount: number;
  readonly embedding?: readonly number[];
}

export interface MemorySearchOptions {
  readonly projectPath?: string;
  readonly maxResults?: number;
  readonly minScore?: number;
  readonly incognito?: boolean;
  readonly scope?: MemoryScope | 'all';
  readonly queryEmbedding?: readonly number[];
  readonly now?: number;
  readonly temporaryHalfLifeDays?: number;
}

export interface MemorySearchResult {
  readonly entry: MemoryEntry;
  readonly score: number;
  readonly lexicalScore: number;
  readonly embeddingScore?: number;
}

export interface MemoryTidyOptions {
  readonly now?: number;
  readonly temporaryTtlDays?: number;
  readonly duplicateThreshold?: number;
  readonly maxLowFreqAccessCount?: number;
  readonly protectImportanceAbove?: number;
}

export interface MemoryTidyMergePlan {
  readonly keepId: string;
  readonly dropIds: readonly string[];
  readonly mergedTags: readonly string[];
  readonly mergedImportance: number;
  readonly mergedDurability: MemoryDurability;
  readonly mergedAccessCount: number;
  readonly mergedLastAccessedAt?: number;
  readonly similarity: number;
}

export interface MemoryTidyPruneCandidate {
  readonly id: string;
  readonly reason: 'expired_temporary';
  readonly ageDays: number;
}

export interface MemoryTidyPlan {
  readonly merges: readonly MemoryTidyMergePlan[];
  readonly prunes: readonly MemoryTidyPruneCandidate[];
}

interface IndexedMemoryDoc {
  entry: MemoryEntry;
  readonly normalizedProjectPath?: string;
  readonly tf: Map<string, number>;
  readonly length: number;
  readonly norm: number;
}

export interface MemorySearchIndex {
  readonly docs: readonly IndexedMemoryDoc[];
  readonly byId: Map<string, IndexedMemoryDoc>;
  readonly df: Map<string, number>;
  readonly avgdl: number;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/** 规范化项目路径以便跨 Windows / POSIX / 尾斜杠差异稳定隔离。 */
export function normalizeProjectPath(projectPath?: string): string | undefined {
  if (!projectPath) return undefined;
  let normalized = projectPath.trim();
  if (!normalized) return undefined;
  // 统一斜杠并小写 Windows 盘符
  normalized = normalized.replace(/\\+/gu, '/');
  if (/^[A-Za-z]:/u.test(normalized)) {
    normalized = normalized[0]!.toLowerCase() + normalized.slice(1);
  }
  // 去除重复斜杠（保留开头双斜杠 UNC 前缀以外）
  if (normalized.startsWith('//')) {
    normalized = '//' + normalized.slice(2).replace(/\/+/gu, '/');
  } else {
    normalized = normalized.replace(/\/+/gu, '/');
  }
  // 去除末尾斜杠（保留根目录 `/` 与 `c:/`）
  while (normalized.length > 1 && normalized.endsWith('/')) {
    if (/^[a-z]:\/$/u.test(normalized)) break;
    normalized = normalized.slice(0, -1);
  }
  return normalized || undefined;
}

/** 规范化标签：小写、去重、最多 12 个。 */
export function normalizeTags(tags?: readonly string[]): readonly string[] {
  if (!tags || tags.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.trim().toLowerCase().replace(/\s+/gu, '-');
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= MAX_MEMORY_TAGS) break;
  }
  return out;
}

function isCjkChar(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
    (code >= 0x3400 && code <= 0x4dbf) || // CJK Extension A
    (code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
    (code >= 0x3040 && code <= 0x30ff) || // Hiragana & Katakana
    (code >= 0xac00 && code <= 0xd7af) // Hangul
  );
}

/**
 * 中英文混合分词：
 * - ASCII/拉丁数字词元转为小写并过滤常见停用词；
 * - 连续 CJK 片段生成二元组（bigram）并保留有效单字（过滤高频虚词）。
 */
export function tokenizeMixed(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens: string[] = [];
  const rawAsciiFallback: string[] = [];
  const len = lower.length;
  let i = 0;

  while (i < len) {
    const code = lower.charCodeAt(i);
    // ASCII 字母或数字连续片段
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      const start = i;
      i++;
      while (i < len) {
        const c = lower.charCodeAt(i);
        if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
          i++;
        } else {
          break;
        }
      }
      const word = lower.slice(start, i);
      rawAsciiFallback.push(word);
      if (word.length >= 2 && !ASCII_STOPWORDS.has(word)) {
        tokens.push(word);
      } else if (/^\d$/u.test(word)) {
        tokens.push(word);
      }
      continue;
    }

    // CJK 连续片段
    if (isCjkChar(code)) {
      const start = i;
      i++;
      while (i < len && isCjkChar(lower.charCodeAt(i))) {
        i++;
      }
      const run = lower.slice(start, i);
      if (run.length === 1) {
        if (!CJK_STOPWORDS.has(run)) {
          tokens.push(run);
        }
      } else {
        for (let j = 0; j < run.length - 1; j++) {
          tokens.push(run.slice(j, j + 2));
        }
        // 对短词（2~3 字）或无停用词的单字补充 unigram 以兼顾召回
        for (let j = 0; j < run.length; j++) {
          const ch = run[j]!;
          if (!CJK_STOPWORDS.has(ch)) {
            tokens.push(ch);
          }
        }
      }
      continue;
    }

    i++;
  }

  if (tokens.length === 0 && rawAsciiFallback.length > 0) {
    return rawAsciiFallback;
  }
  return tokens;
}

function buildTermFrequency(tokens: readonly string[]): { tf: Map<string, number>; norm: number } {
  const tf = new Map<string, number>();
  for (const token of tokens) {
    tf.set(token, (tf.get(token) ?? 0) + 1);
  }
  let sumSq = 0;
  for (const count of tf.values()) {
    sumSq += count * count;
  }
  return { tf, norm: Math.sqrt(sumSq) };
}

/** 构建内存倒排/词频索引供多次检索复用。 */
export function buildSearchIndex(entries: readonly MemoryEntry[]): MemorySearchIndex {
  const docs: IndexedMemoryDoc[] = [];
  const byId = new Map<string, IndexedMemoryDoc>();
  const df = new Map<string, number>();
  let totalLength = 0;

  for (const entry of entries) {
    const tagText = entry.tags.length > 0 ? ` ${entry.tags.join(' ')} ${entry.tags.join(' ')}` : '';
    const tokens = tokenizeMixed(`${entry.content}${tagText}`);
    const { tf, norm } = buildTermFrequency(tokens);
    const length = tokens.length;
    totalLength += length;
    for (const term of tf.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
    const doc: IndexedMemoryDoc = {
      entry,
      normalizedProjectPath: normalizeProjectPath(entry.projectPath),
      tf,
      length,
      norm,
    };
    docs.push(doc);
    byId.set(entry.id, doc);
  }

  return {
    docs,
    byId,
    df,
    avgdl: docs.length > 0 ? totalLength / docs.length : 1,
  };
}

/**
 * 仅原地更新已索引条目的元数据引用（如 `accessCount` / `lastAccessedAt`），
 * 避免非分词字段变化触发整棵 BM25 倒排索引重建（O(1)）。
 */
export function updateIndexedEntry(index: MemorySearchIndex, updatedEntry: MemoryEntry): boolean {
  const doc = index.byId.get(updatedEntry.id);
  if (!doc) return false;
  doc.entry = updatedEntry;
  return true;
}

/** 通用向量余弦相似度（维度不匹配或零向量返回 0）。 */
export function computeCosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  const raw = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  if (raw <= -1) return -1;
  if (raw >= 1) return 1;
  return raw;
}

/** 两段文本的离线词元余弦相似度（0–1），用于 Tidy 重复记忆合并。 */
export function computeTextSimilarity(a: string, b: string): number {
  const normA = a.trim().toLowerCase().replace(/\s+/gu, ' ');
  const normB = b.trim().toLowerCase().replace(/\s+/gu, ' ');
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const tokensA = tokenizeMixed(normA);
  const tokensB = tokenizeMixed(normB);
  if (tokensA.length === 0 || tokensB.length === 0) return 0;

  const freqA = buildTermFrequency(tokensA);
  const freqB = buildTermFrequency(tokensB);
  if (freqA.norm === 0 || freqB.norm === 0) return 0;

  let dot = 0;
  const [smaller, larger] = freqA.tf.size <= freqB.tf.size ? [freqA.tf, freqB.tf] : [freqB.tf, freqA.tf];
  for (const [term, count] of smaller) {
    const other = larger.get(term);
    if (other !== undefined) {
      dot += count * other;
    }
  }
  return clamp01(dot / (freqA.norm * freqB.norm));
}

function isDocInScope(
  doc: IndexedMemoryDoc,
  scopeFilter: MemoryScope | 'all',
  queryProjectPath: string | undefined,
): boolean {
  if (scopeFilter === 'global') {
    return doc.entry.scope === 'global';
  }
  if (scopeFilter === 'project') {
    return doc.entry.scope === 'project' && Boolean(queryProjectPath) && doc.normalizedProjectPath === queryProjectPath;
  }
  if (doc.entry.scope === 'global') {
    return true;
  }
  return Boolean(queryProjectPath) && doc.normalizedProjectPath === queryProjectPath;
}

function computeBm25Normalized(
  doc: IndexedMemoryDoc,
  queryTerms: Map<string, number>,
  dfMap: Map<string, number>,
  totalDocs: number,
  avgdl: number,
): number {
  if (doc.length === 0 || queryTerms.size === 0 || totalDocs === 0) return 0;
  const safeAvgdl = avgdl > 0 ? avgdl : 1;
  let score = 0;
  let maxPossible = 0;

  for (const [term, qFreq] of queryTerms) {
    const df = dfMap.get(term) ?? 0;
    const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
    const qWeight = 1 + Math.log(qFreq);
    // 理论上限：文档中命中该词且文档长度接近平均长度
    maxPossible += idf * qWeight;

    const tf = doc.tf.get(term) ?? 0;
    if (tf <= 0) continue;
    const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (doc.length / safeAvgdl));
    // BM25 在 (tf=1, length=avgdl) 时恰好为 1.0，多频/短文档会平滑上升
    const tfNorm = (tf * (BM25_K1 + 1)) / denom;
    score += idf * qWeight * tfNorm;
  }

  if (maxPossible <= 0 || score <= 0) return 0;
  return clamp01(score / maxPossible);
}

/**
 * 检索与查询最相关的长期记忆：
 * - `incognito === true` 时严格返回空数组；
 * - 仅检索 `global` 与匹配规范化 `projectPath` 的 `project` 记忆，避免跨项目串味；
 * - 若条目与查询均包含 `embedding`，融合余弦相似度；
 * - 结合 `importance`、项目作用域加权与时间衰减（`temporary` 衰减，`permanent` 不衰减）。
 */
export function retrieveRelevant(
  entriesOrIndex: readonly MemoryEntry[] | MemorySearchIndex,
  query: string,
  options?: MemorySearchOptions,
): MemorySearchResult[] {
  if (options?.incognito === true) {
    return [];
  }

  const trimmedQuery = query.trim();
  const hasQueryEmbedding = Boolean(options?.queryEmbedding && options.queryEmbedding.length > 0);
  if (!trimmedQuery && !hasQueryEmbedding) {
    return [];
  }

  const index = Array.isArray(entriesOrIndex) ? buildSearchIndex(entriesOrIndex) : (entriesOrIndex as MemorySearchIndex);
  if (index.docs.length === 0) return [];

  const scopeFilter = options?.scope ?? 'all';
  const queryProjectPath = normalizeProjectPath(options?.projectPath);
  const maxResults =
    typeof options?.maxResults === 'number' && Number.isFinite(options.maxResults)
      ? Math.max(0, Math.floor(options.maxResults))
      : DEFAULT_MAX_RETRIEVED;
  if (maxResults === 0) return [];

  const minScore =
    typeof options?.minScore === 'number' && Number.isFinite(options.minScore)
      ? options.minScore
      : DEFAULT_MIN_SCORE;
  const now = options?.now ?? Date.now();
  const halfLifeDays =
    typeof options?.temporaryHalfLifeDays === 'number' && options.temporaryHalfLifeDays > 0
      ? options.temporaryHalfLifeDays
      : DEFAULT_TEMPORARY_HALF_LIFE_DAYS;

  const queryTokens = trimmedQuery ? tokenizeMixed(trimmedQuery) : [];
  const queryTf = new Map<string, number>();
  for (const token of queryTokens) {
    queryTf.set(token, (queryTf.get(token) ?? 0) + 1);
  }

  const totalDocs = index.docs.length;
  const scored: Array<{
    readonly result: MemorySearchResult;
    readonly sortScore: number;
    readonly projectBoosted: boolean;
  }> = [];

  for (const doc of index.docs) {
    if (!isDocInScope(doc, scopeFilter, queryProjectPath)) continue;

    const lexicalScore = computeBm25Normalized(doc, queryTf, index.df, totalDocs, index.avgdl);

    let embeddingScore: number | undefined;
    if (hasQueryEmbedding && doc.entry.embedding && doc.entry.embedding.length > 0) {
      embeddingScore = clamp01(computeCosineSimilarity(doc.entry.embedding, options!.queryEmbedding!));
    }

    let baseRelevance = 0;
    if (embeddingScore !== undefined && queryTf.size > 0) {
      baseRelevance = 0.45 * lexicalScore + 0.55 * embeddingScore;
    } else if (embeddingScore !== undefined) {
      baseRelevance = embeddingScore;
    } else {
      baseRelevance = lexicalScore;
    }

    if (baseRelevance <= 0) continue;

    const importanceFactor = 0.7 + 0.5 * clamp01(doc.entry.importance);
    const projectBoosted = doc.entry.scope === 'project' && Boolean(queryProjectPath) && doc.normalizedProjectPath === queryProjectPath;
    const scopeBoost = projectBoosted ? 1.15 : 1;

    let decayFactor = 1;
    if (doc.entry.durability === 'temporary') {
      const refTs = doc.entry.lastAccessedAt ?? doc.entry.updatedAt ?? doc.entry.createdAt;
      const ageDays = Math.max(0, (now - refTs) / MS_PER_DAY);
      decayFactor = Math.pow(0.5, ageDays / halfLifeDays);
    }

    const rawScore = baseRelevance * importanceFactor * scopeBoost * decayFactor;
    const roundedScore = Number(rawScore.toFixed(4));
    if (roundedScore < minScore) continue;

    scored.push({
      sortScore: rawScore,
      projectBoosted,
      result: {
        entry: doc.entry,
        score: roundedScore,
        lexicalScore: Number(lexicalScore.toFixed(4)),
        ...(embeddingScore !== undefined ? { embeddingScore: Number(embeddingScore.toFixed(4)) } : {}),
      },
    });
  }

  scored.sort((a, b) => {
    if (b.sortScore !== a.sortScore) return b.sortScore - a.sortScore;
    if (a.projectBoosted !== b.projectBoosted) return a.projectBoosted ? -1 : 1;
    if (b.result.entry.importance !== a.result.entry.importance) {
      return b.result.entry.importance - a.result.entry.importance;
    }
    return b.result.entry.updatedAt - a.result.entry.updatedAt;
  });

  return scored.slice(0, maxResults).map((item) => item.result);
}

/**
 * 分析重复记忆与过期低频临时记忆，供 `MemoryStore.tidy()` 执行一键整理：
 * - 仅在同一作用域（`global` 或相同规范化 `projectPath`）内合并高相似度重复条目；
 * - 合并时保留最高 `importance`、`permanent` 标记、合并 `tags` 并累加 `accessCount`；
 * - 清理过期且低频的 `temporary` 条目（高重要度 `>= protectImportanceAbove` 的条目受到保护）。
 */
export function findDuplicatesAndPruneCandidates(
  entries: readonly MemoryEntry[],
  options?: MemoryTidyOptions,
): MemoryTidyPlan {
  const now = options?.now ?? Date.now();
  const temporaryTtlDays =
    typeof options?.temporaryTtlDays === 'number' && options.temporaryTtlDays >= 0
      ? options.temporaryTtlDays
      : DEFAULT_TEMPORARY_TTL_DAYS;
  const duplicateThreshold =
    typeof options?.duplicateThreshold === 'number' && Number.isFinite(options.duplicateThreshold)
      ? clamp01(options.duplicateThreshold)
      : DEFAULT_DUPLICATE_THRESHOLD;
  const maxLowFreqAccessCount =
    typeof options?.maxLowFreqAccessCount === 'number' && Number.isFinite(options.maxLowFreqAccessCount)
      ? Math.max(0, Math.floor(options.maxLowFreqAccessCount))
      : 1;
  const protectImportanceAbove =
    typeof options?.protectImportanceAbove === 'number' && Number.isFinite(options.protectImportanceAbove)
      ? options.protectImportanceAbove
      : 0.8;

  // 按作用域 + 规范化项目路径分桶
  const buckets = new Map<string, MemoryEntry[]>();
  for (const entry of entries) {
    const bucketKey =
      entry.scope === 'global'
        ? 'global'
        : `project:${normalizeProjectPath(entry.projectPath) ?? ''}`;
    const list = buckets.get(bucketKey);
    if (list) {
      list.push(entry);
    } else {
      buckets.set(bucketKey, [entry]);
    }
  }

  const merges: MemoryTidyMergePlan[] = [];
  const droppedIds = new Set<string>();

  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;
    // 优先保留：permanent > 高 importance > 高 accessCount > 更丰富内容 > 更新时间
    const ordered = [...bucket].sort((a, b) => {
      const durDiff = (b.durability === 'permanent' ? 1 : 0) - (a.durability === 'permanent' ? 1 : 0);
      if (durDiff !== 0) return durDiff;
      if (b.importance !== a.importance) return b.importance - a.importance;
      if (b.accessCount !== a.accessCount) return b.accessCount - a.accessCount;
      if (b.content.length !== a.content.length) return b.content.length - a.content.length;
      return b.updatedAt - a.updatedAt;
    });

    for (let i = 0; i < ordered.length; i++) {
      const keep = ordered[i]!;
      if (droppedIds.has(keep.id)) continue;

      const drops: MemoryEntry[] = [];
      let maxSim = 0;
      for (let j = i + 1; j < ordered.length; j++) {
        const candidate = ordered[j]!;
        if (droppedIds.has(candidate.id)) continue;
        const sim = computeTextSimilarity(keep.content, candidate.content);
        if (sim >= duplicateThreshold) {
          drops.push(candidate);
          droppedIds.add(candidate.id);
          if (sim > maxSim) maxSim = sim;
        }
      }

      if (drops.length > 0) {
        const all = [keep, ...drops];
        let mergedLastAccessedAt: number | undefined;
        for (const item of all) {
          if (item.lastAccessedAt !== undefined) {
            if (mergedLastAccessedAt === undefined || item.lastAccessedAt > mergedLastAccessedAt) {
              mergedLastAccessedAt = item.lastAccessedAt;
            }
          }
        }
        merges.push({
          keepId: keep.id,
          dropIds: drops.map((d) => d.id),
          mergedTags: normalizeTags(all.flatMap((d) => d.tags)),
          mergedImportance: Math.max(...all.map((d) => d.importance)),
          mergedDurability: all.some((d) => d.durability === 'permanent') ? 'permanent' : 'temporary',
          mergedAccessCount: all.reduce((sum, d) => sum + d.accessCount, 0),
          ...(mergedLastAccessedAt !== undefined ? { mergedLastAccessedAt } : {}),
          similarity: Number(maxSim.toFixed(4)),
        });
      }
    }
  }

  const prunes: MemoryTidyPruneCandidate[] = [];
  for (const entry of entries) {
    if (droppedIds.has(entry.id)) continue;
    if (entry.durability !== 'temporary') continue;
    if (entry.importance >= protectImportanceAbove) continue;
    if (entry.accessCount > maxLowFreqAccessCount) continue;

    const refTs = entry.lastAccessedAt ?? entry.updatedAt ?? entry.createdAt;
    const ageDays = Math.max(0, (now - refTs) / MS_PER_DAY);
    if (ageDays >= temporaryTtlDays) {
      prunes.push({
        id: entry.id,
        reason: 'expired_temporary',
        ageDays: Number(ageDays.toFixed(2)),
      });
    }
  }

  return { merges, prunes };
}
