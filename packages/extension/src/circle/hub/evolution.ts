/**
 * 双环自进化核心引擎（纯函数与确定性算法）：
 * - 可操作性门槛过滤（拒绝空泛废话）
 * - 跨措辞多维去重与语义归并（Scope + 中英文词元 Jaccard 相似度）
 * - 严格按不同自然日（YYYY-MM-DD）计数，避免单日反复调试误触三振
 * - 倒金字塔硬化选层（Lint/AST -> 回归测试 -> 模块规范）
 * - 三振晋升触发与每周约束 GC 园丁
 * - GitLab MR Review 纠偏评论自动打捞
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type {
  CircleHardeningKind,
  CircleLessonOccurrence,
  CircleLessonSignalSource,
  CircleLessonView,
  CircleReplayVerification,
} from '@harness-deck/shared';

export const THREE_STRIKE_THRESHOLD = 3;
export const DEFAULT_GC_STALE_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface CandidateLessonInput {
  readonly scope: string;
  readonly pattern: string;
  readonly triggerCondition: string;
  readonly summary: string;
  readonly source: CircleLessonSignalSource;
  /** `YYYY-MM-DD`；省略时按 `now` 计算 UTC+0 ISO 日期。 */
  readonly dateKey?: string;
  readonly repoKey?: string;
  readonly commitHash?: string;
  readonly mrUrl?: string;
  readonly threadMessageId?: string;
  readonly authorHandle?: string;
  readonly ownerHandle?: string;
}

export interface IngestLessonResult {
  readonly accepted: boolean;
  readonly rejectReason?: string;
  readonly merged: boolean;
  readonly triggeredPromotion: boolean;
  readonly lesson?: CircleLessonView;
  readonly lessons: readonly CircleLessonView[];
}

export interface GitlabReviewNoteInput {
  readonly id: string;
  readonly body: string;
  readonly authorUsername: string;
  readonly createdAt: string;
  readonly mrUrl: string;
  readonly repoKey: string;
  readonly filePath?: string;
  readonly commitHash?: string;
}

const VAGUE_PATTERNS = [
  /^(?:注意代码质量|写好测试|小心一点|注意安全|提高性能|规范代码|be careful|write better code|improve quality|fix bug)\.?$/iu,
];

/** 将日期毫秒时间戳格式化为 `YYYY-MM-DD`。 */
export function formatDateKey(timestampMs: number): string {
  const date = new Date(timestampMs);
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 阶段 A：可操作性门槛过滤。
 * 规则必须足够具体且包含触发场景，避免向错题本注入毫无约束力的空泛建议。
 */
export function validateActionableLesson(input: Pick<CandidateLessonInput, 'pattern' | 'triggerCondition'>): {
  readonly ok: boolean;
  readonly reason?: string;
} {
  const pattern = input.pattern.trim();
  const trigger = input.triggerCondition.trim();
  if (pattern.length < 8) {
    return { ok: false, reason: '规则描述过短，缺少具体可执行的约束内容' };
  }
  if (trigger.length < 4) {
    return { ok: false, reason: '缺少明确触发条件（When）' };
  }
  if (VAGUE_PATTERNS.some((re) => re.test(pattern))) {
    return { ok: false, reason: '过于空泛，缺少可检验的工程约束' };
  }
  return { ok: true };
}

/**
 * 提取中英文混合特征词元集合：
 * - 英文/数字/标识符按小写分词（保留技术词如 `tofixed`, `null`, `idempotent`, `xss`, `regexp`）；
 * - 连续中文按 2-gram 切分，使“金额未判空”与“空值导致金额计算异常”共享重叠特征。
 */
export function extractSemanticTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const normalized = text.toLowerCase();

  for (const match of normalized.matchAll(/[a-z][a-z0-9_-]{1,}/gu)) {
    const word = match[0];
    if (word.length >= 2) tokens.add(word);
  }

  for (const match of normalized.matchAll(/[\u4e00-\u9fff]+/gu)) {
    const seg = match[0];
    if (seg.length === 1) {
      tokens.add(seg);
      continue;
    }
    for (let i = 0; i < seg.length - 1; i += 1) {
      tokens.add(seg.slice(i, i + 2));
    }
  }
  return tokens;
}

/** 计算两个文本的 Jaccard 语义词元相似度（[0, 1]）。 */
export function computeLessonSimilarity(a: string, b: string): number {
  const setA = extractSemanticTokens(a);
  const setB = extractSemanticTokens(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** 判断两个作用域是否兼容（相同或父子关系，如 `web-admin` 与 `web-admin:src/pay/**`）。 */
export function scopesCompatible(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (normA === normB) return true;
  const repoA = normA.split(':')[0];
  const repoB = normB.split(':')[0];
  return Boolean(repoA && repoA === repoB);
}

/**
 * 阶段 B：多维去重查找——在兼容 scope 内查找同根因的既有错题。
 */
export function findMatchingLesson(
  existing: readonly CircleLessonView[],
  candidate: Pick<CandidateLessonInput, 'scope' | 'pattern' | 'triggerCondition'>,
  threshold = 0.28,
): CircleLessonView | undefined {
  const candidateText = `${candidate.pattern} ${candidate.triggerCondition}`;
  let best: CircleLessonView | undefined;
  let bestScore = threshold;

  for (const lesson of existing) {
    if (lesson.status === 'archived') continue;
    if (!scopesCompatible(lesson.scope, candidate.scope)) continue;
    const existingText = `${lesson.pattern} ${lesson.triggerCondition}`;
    if (lesson.pattern.trim().toLowerCase() === candidate.pattern.trim().toLowerCase()) {
      return lesson;
    }
    const score = computeLessonSimilarity(existingText, candidateText);
    if (score >= bestScore) {
      bestScore = score;
      best = lesson;
    }
  }
  return best;
}

/**
 * 倒金字塔硬化选层：优先将重复教训压成确定性硬门禁，实在无法形式化才落文档。
 */
export function recommendHardeningKind(pattern: string, triggerCondition: string): CircleHardeningKind {
  const text = `${pattern} ${triggerCondition}`.toLowerCase();
  if (/(?:禁止|严禁|lint|ast|eslint|oxlint|正则|regexp|import|any|硬编码|浮点|console\.log|硬编|包级|forbidden|ban|style)/u.test(text)) {
    return 'lint_ast';
  }
  if (/(?:空指针|判空|null|undefined|幂等|契约|字段|接口|api|dto|超时|并发|竞态|xss|注入|越权|回退|测试|单测|断言|contract|schema|timeout|race)/u.test(text)) {
    return 'regression_test';
  }
  return 'code_standard';
}

function nextLessonId(existing: readonly CircleLessonView[]): string {
  let maxNum = 0;
  for (const item of existing) {
    const match = /^LSN-(\d+)$/u.exec(item.id);
    if (match) {
      const n = Number(match[1]);
      if (n > maxNum) maxNum = n;
    }
  }
  return `LSN-${String(maxNum + 1).padStart(3, '0')}`;
}

function countDistinctDates(occurrences: readonly CircleLessonOccurrence[]): number {
  return new Set(occurrences.map((o) => o.dateKey)).size;
}

/** 构建模拟或真实的历史 3 次事故回放验真记录。 */
export function buildReplayVerification(
  lesson: CircleLessonView,
  guardFilePath: string,
  guardDiffPreview: string,
  now: number,
  options?: {
    readonly totalHistoricalCommits?: number;
    readonly matchedFailures?: number;
    readonly latestPassed?: boolean;
  },
): CircleReplayVerification {
  const total = options?.totalHistoricalCommits ?? Math.max(THREE_STRIKE_THRESHOLD, lesson.distinctDatesCount);
  const matched = options?.matchedFailures ?? total;
  return {
    totalHistoricalCommits: total,
    matchedFailures: matched,
    latestPassed: options?.latestPassed ?? true,
    guardFilePath,
    guardDiffPreview,
    verifiedAt: now,
  };
}

/**
 * 写入/归并一条错题复发记录，严格按不同自然日累计 `distinctDatesCount`；
 * 当不同日期复发达到 3 次时自动将状态切换为 `promotion_proposed`。
 */
export function ingestLessonOccurrence(
  existing: readonly CircleLessonView[],
  input: CandidateLessonInput,
  now: number,
): IngestLessonResult {
  const valid = validateActionableLesson(input);
  if (!valid.ok) {
    return {
      accepted: false,
      rejectReason: valid.reason,
      merged: false,
      triggeredPromotion: false,
      lessons: existing,
    };
  }

  const dateKey = input.dateKey ?? formatDateKey(now);
  const occurrence: CircleLessonOccurrence = {
    id: `occ-${randomUUID().slice(0, 8)}`,
    dateKey,
    timestamp: now,
    source: input.source,
    summary: input.summary.trim(),
    ...(input.repoKey ? { repoKey: input.repoKey } : {}),
    ...(input.commitHash ? { commitHash: input.commitHash } : {}),
    ...(input.mrUrl ? { mrUrl: input.mrUrl } : {}),
    ...(input.threadMessageId ? { threadMessageId: input.threadMessageId } : {}),
    ...(input.authorHandle ? { authorHandle: input.authorHandle } : {}),
  };

  const matched = findMatchingLesson(existing, input);
  if (matched) {
    const nextOccurrences = [...matched.occurrences, occurrence];
    const distinctDatesCount = countDistinctDates(nextOccurrences);
    const shouldPromote = matched.status === 'observing' && distinctDatesCount >= THREE_STRIKE_THRESHOLD;
    const nextStatus = shouldPromote ? 'promotion_proposed' : matched.status;
    const updated: CircleLessonView = {
      ...matched,
      occurrences: nextOccurrences,
      distinctDatesCount,
      status: nextStatus,
      lastSeenAt: now,
      ...(input.repoKey && !matched.targetRepoKey ? { targetRepoKey: input.repoKey } : {}),
      ...(input.ownerHandle && !matched.ownerHandle ? { ownerHandle: input.ownerHandle } : {}),
    };
    return {
      accepted: true,
      merged: true,
      triggeredPromotion: shouldPromote,
      lesson: updated,
      lessons: existing.map((item) => (item.id === matched.id ? updated : item)),
    };
  }

  const repoFromScope = input.scope.includes(':') ? input.scope.split(':')[0] : input.scope !== 'cross-repo' ? input.scope : undefined;
  const created: CircleLessonView = {
    id: nextLessonId(existing),
    scope: input.scope.trim(),
    pattern: input.pattern.trim(),
    triggerCondition: input.triggerCondition.trim(),
    distinctDatesCount: 1,
    status: 'observing',
    recommendedHardening: recommendHardeningKind(input.pattern, input.triggerCondition),
    occurrences: [occurrence],
    ...(input.repoKey || repoFromScope ? { targetRepoKey: input.repoKey ?? repoFromScope } : {}),
    ...(input.ownerHandle ? { ownerHandle: input.ownerHandle } : {}),
    createdAt: now,
    lastSeenAt: now,
  };

  return {
    accepted: true,
    merged: false,
    triggeredPromotion: false,
    lesson: created,
    lessons: [created, ...existing],
  };
}

/**
 * 每周约束 GC 园丁：
 * - 将超过 `staleDays` 天未再复发的观察期错题自动归档；
 * - 返回被归档的错题 ID 列表与更新后的全量列表。
 */
export function runConstraintGc(
  existing: readonly CircleLessonView[],
  now: number,
  staleDays = DEFAULT_GC_STALE_DAYS,
): {
  readonly archivedIds: readonly string[];
  readonly promotedRetiredIds: readonly string[];
  readonly lessons: readonly CircleLessonView[];
} {
  const cutoff = now - staleDays * DAY_MS;
  const archivedIds: string[] = [];
  const promotedRetiredIds: string[] = [];

  const next = existing.map((lesson) => {
    if (lesson.status === 'observing' && lesson.lastSeenAt < cutoff) {
      archivedIds.push(lesson.id);
      return { ...lesson, status: 'archived' as const };
    }
    if (lesson.status === 'promoted' && lesson.promotedMrUrl) {
      promotedRetiredIds.push(lesson.id);
    }
    return lesson;
  });

  return { archivedIds, promotedRetiredIds, lessons: next };
}

/**
 * 渐进式上下文路由：按当前仓库与正在改动的文件路径，仅筛选相关错题（排除已归档与已硬化进 CI 的冗余软规则）。
 */
export function queryRelevantLessons(
  lessons: readonly CircleLessonView[],
  params: { readonly repoKey?: string; readonly filePaths?: readonly string[]; readonly limit?: number },
): readonly CircleLessonView[] {
  const limit = params.limit ?? 12;
  const repoKey = params.repoKey?.trim().toLowerCase();
  const normalizedPaths = (params.filePaths ?? []).map((p) => p.replace(/\\/gu, '/').toLowerCase());

  const scored: { readonly lesson: CircleLessonView; readonly score: number }[] = [];
  for (const lesson of lessons) {
    if (lesson.status === 'archived') continue;
    // 已晋升并合并硬门禁 MR 的规则从日常提示词摘除，避免浪费上下文 Token
    if (lesson.status === 'promoted' && lesson.promotedMrUrl) continue;

    const scopeLower = lesson.scope.toLowerCase();
    let score = 0;
    if (scopeLower === 'cross-repo') {
      score = 2;
    } else if (repoKey && (scopeLower === repoKey || scopeLower.startsWith(`${repoKey}:`))) {
      score = 4;
      const subGlob = scopeLower.includes(':') ? scopeLower.split(':').slice(1).join(':') : '';
      if (subGlob && normalizedPaths.length > 0) {
        const prefix = subGlob.replace(/\*+.*$/u, '').replace(/\/+$/u, '');
        if (prefix && normalizedPaths.some((p) => p.includes(prefix))) {
          score = 8;
        }
      }
    } else if (!repoKey) {
      score = 1;
    }

    if (score > 0) {
      scored.push({ lesson, score: score + lesson.distinctDatesCount });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || b.lesson.lastSeenAt - a.lesson.lastSeenAt)
    .slice(0, limit)
    .map((entry) => entry.lesson);
}

const REVIEW_DIRECTIVE_RE =
  /(?:不要|禁止|严禁|必须|务必|避免|漏了|缺少|应该|改成|不能|别直接|please avoid|must not|should not|never |do not |don't |missing |instead of )/iu;

/**
 * 从私有 GitLab MR Review 讨论中打捞具有复用价值的纠偏意见，喂给夜间复盘官。
 */
export function extractLessonsFromGitlabReviews(notes: readonly GitlabReviewNoteInput[]): readonly CandidateLessonInput[] {
  const out: CandidateLessonInput[] = [];
  for (const note of notes) {
    const clean = note.body.replace(/\s+/gu, ' ').trim();
    if (clean.length < 12 || !REVIEW_DIRECTIVE_RE.test(clean)) continue;
    const scope = note.filePath
      ? `${note.repoKey}:${note.filePath.split('/').slice(0, 2).join('/')}/**`
      : note.repoKey;
    const parsedTime = Date.parse(note.createdAt);
    const dateKey = Number.isFinite(parsedTime) ? formatDateKey(parsedTime) : undefined;
    out.push({
      scope,
      pattern: clean.slice(0, 240),
      triggerCondition: note.filePath ? `修改 ${note.filePath} 相关逻辑时` : `在 ${note.repoKey} 提交 MR 时`,
      summary: `GitLab MR Review (@${note.authorUsername}): ${clean.slice(0, 180)}`,
      source: 'gitlab_review',
      ...(dateKey ? { dateKey } : {}),
      repoKey: note.repoKey,
      ...(note.commitHash ? { commitHash: note.commitHash } : {}),
      mrUrl: note.mrUrl,
      authorHandle: note.authorUsername,
    });
  }
  return out;
}

const REWORK_SUBJECT_RE = /^(?:fix|hotfix|bugfix|revert)\b|修复|回滚|返工|兜底/iu;
const EXPLICIT_REWORK_RE = /^(?:revert|hotfix)\b/iu;
const execFileAsync = promisify(execFile);

interface ParsedGitCommit {
  readonly hash: string;
  readonly authorDateIso: string;
  readonly authorName: string;
  readonly subject: string;
  readonly files: readonly string[];
}

/**
 * 从本地真实 Git 历史中打捞返工提交（修复/回滚/兜底类且重复触碰近期已改动文件，或显式 revert/hotfix），
 * 生成可供夜间复盘官消费的可执行错题候选；非 Git 目录或命令失败一律静默返回空数组。
 */
export async function scanLocalGitReworks(
  repoPath: string,
  repoKey: string,
  options?: { readonly sinceHours?: number; readonly maxCommits?: number },
): Promise<readonly CandidateLessonInput[]> {
  try {
    const sinceHours = Math.max(1, Math.min(24 * 365, Math.floor(options?.sinceHours ?? 24)));
    const maxCommits = Math.max(1, Math.min(1000, Math.floor(options?.maxCommits ?? 120)));
    const { stdout } = await execFileAsync(
      'git',
      [
        'log',
        `--since=${sinceHours} hours ago`,
        `--max-count=${maxCommits}`,
        '--name-only',
        '--format=COMMIT:%H%x1f%aI%x1f%an%x1f%s',
      ],
      { cwd: repoPath, timeout: 10_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
    );

    const commits: ParsedGitCommit[] = [];
    let current: {
      hash: string;
      authorDateIso: string;
      authorName: string;
      subject: string;
      files: string[];
    } | undefined;
    for (const rawLine of stdout.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('COMMIT:')) {
        const [hash, authorDateIso, authorName, ...subjectParts] = line.slice('COMMIT:'.length).split('\x1f');
        if (hash && authorDateIso && authorName) {
          current = {
            hash,
            authorDateIso,
            authorName,
            subject: subjectParts.join('\x1f').trim(),
            files: [],
          };
          commits.push(current);
        } else {
          current = undefined;
        }
      } else if (current) {
        current.files.push(line);
      }
    }

    // git log 按时间倒序输出；反转为从旧到新，以便追踪窗口内更早提交触碰过的文件
    const chronological = commits.reverse();
    const seenFiles = new Set<string>();
    const candidates: CandidateLessonInput[] = [];
    const seenCommits = new Set<string>();

    for (const commit of chronological) {
      if (seenCommits.has(commit.hash)) continue;
      seenCommits.add(commit.hash);
      const isReworkSubject = REWORK_SUBJECT_RE.test(commit.subject);
      const isChurn = commit.files.some((f) => seenFiles.has(f));
      if (isReworkSubject && (isChurn || EXPLICIT_REWORK_RE.test(commit.subject))) {
        const firstFile = commit.files[0];
        const cleanSubject = commit.subject
          .replace(/^(?:fix|hotfix|bugfix|revert)(?:\([^)]*\))?!?:\s*/iu, '')
          .replace(/\s+/gu, ' ')
          .trim()
          .slice(0, 120) || commit.subject.slice(0, 120);
        const topDir = firstFile?.includes('/') ? firstFile.split('/')[0] : undefined;
        const scope = topDir ? `${repoKey}:${topDir}/**` : repoKey;
        const triggerCondition = firstFile ? `修改 ${firstFile} 相关逻辑时` : `在 ${repoKey} 提交改动时`;
        const pattern = firstFile
          ? `在 ${firstFile} 中处理「${cleanSubject}」相关改动时必须补齐边界条件与回归校验，避免后续返工`
          : `在 ${repoKey} 提交「${cleanSubject}」相关改动时必须补齐前置检查与回归验证，避免重复回滚`;
        const parsedTime = Date.parse(commit.authorDateIso);
        const dateKey = Number.isFinite(parsedTime) ? formatDateKey(parsedTime) : undefined;
        candidates.push({
          scope,
          pattern,
          triggerCondition,
          summary: `Git 返工 (${commit.hash.slice(0, 8)}): ${commit.subject}`,
          source: 'git_rework',
          ...(dateKey ? { dateKey } : {}),
          repoKey,
          commitHash: commit.hash,
          authorHandle: commit.authorName,
        });
        if (candidates.length >= 10) break;
      }
      for (const f of commit.files) seenFiles.add(f);
    }

    return candidates;
  } catch {
    return [];
  }
}

/** 将结构化错题本导出为团队可读的 `LESSONS.md` 备份文档。 */
export function renderLessonsMarkdown(circleName: string, lessons: readonly CircleLessonView[]): string {
  const lines: string[] = [
    `# ${circleName} · 团队错题本（LESSONS）`,
    '',
    '> 由 Halo Circle Hub 数据库自动导出，严格按不同自然日累计复发并在三振时推动硬化为业务仓门禁。',
    '',
  ];
  for (const lesson of lessons) {
    const dates = [...new Set(lesson.occurrences.map((o) => o.dateKey))].join(', ');
    lines.push(`## ${lesson.id} [${lesson.status}] · Seen ${lesson.distinctDatesCount}x (${dates})`);
    lines.push(`- **作用域**：\`${lesson.scope}\``);
    lines.push(`- **触发条件**：${lesson.triggerCondition}`);
    lines.push(`- **防错规则**：${lesson.pattern}`);
    lines.push(`- **推荐硬化层**：\`${lesson.recommendedHardening}\``);
    if (lesson.promotedMrUrl) {
      lines.push(`- **晋升硬门禁 MR**：${lesson.promotedMrUrl}`);
    }
    lines.push('- **事故现场**：');
    for (const occ of lesson.occurrences) {
      const ref = [occ.commitHash ? `commit \`${occ.commitHash.slice(0, 8)}\`` : '', occ.mrUrl ? `MR ${occ.mrUrl}` : '']
        .filter(Boolean)
        .join(' · ');
      lines.push(`  - [${occ.dateKey}] (${occ.source}) ${occ.summary}${ref ? ` — ${ref}` : ''}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
