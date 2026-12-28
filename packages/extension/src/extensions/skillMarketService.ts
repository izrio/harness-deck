/**
 * 在线 Agent 技能市场服务：对接 skills.sh 榜单与检索 API、官方 GitHub 技能仓库及 SKILL.md 详情拉取。
 */
import type {
  SkillMarketCategory,
  SkillMarketDetail,
  SkillMarketItem,
  SkillMarketSort,
  SkillMarketState,
} from '@harness-deck/shared';
import { createProxyAwareFetch, describeFetchError, type FetchLike } from '../providers/proxyFetch.ts';
import {
  BUILTIN_SKILL_BY_KEY,
  BUILTIN_SKILL_MARKET,
  FETCH_TIMEOUT_MS,
  SKILL_MD_FETCH_TIMEOUT_MS,
  fetchTextCapped,
  isRecord,
} from './marketBuiltins.ts';
import { parseSkillMarkdown } from './skillService.ts';

const SKILLS_SH_ORIGIN = 'https://skills.sh';
const SKILLS_SH_SEARCH_ENDPOINT = `${SKILLS_SH_ORIGIN}/api/search`;
const SKILLS_SH_LEADERBOARD_ENDPOINT = `${SKILLS_SH_ORIGIN}/api/skills`;
const SKILL_MARKET_CACHE_TTL_MS = 10 * 60 * 1000;
const SKILL_DETAIL_CACHE_TTL_MS = 10 * 60 * 1000;

export interface SkillRepoSource {
  readonly repo: string;
  readonly ref: string;
  readonly idPrefix: string;
  readonly publisher: string;
  readonly trust: 'official' | 'verified' | 'community';
  readonly defaultCategory: SkillMarketCategory;
  /** 允许读取的技能父目录（`*` 匹配单级目录片段，`''` 表示仓库根），对齐 Kettu `skill-catalog.ts`。 */
  readonly read: readonly string[];
  /** 跳过读取的目录模式。 */
  readonly skip?: readonly string[];
}

/** 对齐 Kettu `src/agent-host/marketplace/skill-catalog.ts` 的 12 个精选官方与社区 GitHub 技能仓库。 */
export const KETTU_SKILL_REPOSITORIES: readonly SkillRepoSource[] = [
  { repo: 'anthropics/skills', ref: 'main', idPrefix: 'anthropic', publisher: 'Anthropic', trust: 'official', defaultCategory: 'docs', read: ['skills'] },
  { repo: 'obra/superpowers', ref: 'main', idPrefix: 'obra', publisher: 'Jesse Vincent', trust: 'community', defaultCategory: 'dev', read: ['skills'] },
  {
    repo: 'mattpocock/skills',
    ref: 'main',
    idPrefix: 'mattpocock',
    publisher: 'Matt Pocock',
    trust: 'community',
    defaultCategory: 'dev',
    read: ['skills'],
    skip: ['skills/in-progress'],
  },
  { repo: 'addyosmani/agent-skills', ref: 'main', idPrefix: 'addyosmani', publisher: 'Addy Osmani', trust: 'community', defaultCategory: 'frontend', read: ['skills'] },
  { repo: 'trailofbits/skills', ref: 'main', idPrefix: 'trailofbits', publisher: 'Trail of Bits', trust: 'verified', defaultCategory: 'dev', read: ['plugins/*/skills'] },
  {
    repo: 'openai/skills',
    ref: 'main',
    idPrefix: 'openai',
    publisher: 'OpenAI',
    trust: 'official',
    defaultCategory: 'dev',
    read: ['skills/.curated'],
    skip: ['skills/.curated/figma*'],
  },
  { repo: 'vercel-labs/agent-skills', ref: 'main', idPrefix: 'vercel', publisher: 'Vercel Labs', trust: 'official', defaultCategory: 'frontend', read: ['skills'] },
  { repo: 'emilkowalski/skills', ref: 'main', idPrefix: 'emilkowalski', publisher: 'Emil Kowalski', trust: 'community', defaultCategory: 'design', read: ['skills'] },
  { repo: 'cloudflare/skills', ref: 'main', idPrefix: 'cloudflare', publisher: 'Cloudflare', trust: 'official', defaultCategory: 'dev', read: ['skills'] },
  { repo: 'supabase/agent-skills', ref: 'main', idPrefix: 'supabase', publisher: 'Supabase', trust: 'official', defaultCategory: 'dev', read: ['skills'] },
  { repo: 'prisma/skills', ref: 'main', idPrefix: 'prisma', publisher: 'Prisma', trust: 'official', defaultCategory: 'dev', read: [''] },
  { repo: 'expo/skills', ref: 'main', idPrefix: 'expo', publisher: 'Expo', trust: 'official', defaultCategory: 'frontend', read: ['plugins/*/skills'] },
];

const KETTU_SKILL_REPO_BY_ID = new Map(KETTU_SKILL_REPOSITORIES.map((r) => [r.repo.toLowerCase(), r]));

/** 判断某技能目录是否命中 Kettu `read`/`skip` 路径模式（`*` 匹配单级目录内的任意片段）。 */
function matchesFolderPattern(pattern: string, folder: string): boolean {
  if (pattern === '') return true;
  const want = pattern.split('/');
  const parts = folder === '' ? [] : folder.split('/');
  if (parts.length < want.length) return false;
  for (let i = 0; i < want.length; i += 1) {
    const seg = want[i]!;
    const got = parts[i]!;
    if (seg === '*') continue;
    if (seg.includes('*')) {
      const rx = new RegExp(`^${seg.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*')}$`, 'u');
      if (!rx.test(got)) return false;
    } else if (seg !== got) {
      return false;
    }
  }
  return true;
}

function isSkillSubpathAllowed(source: SkillRepoSource, subpath: string): boolean {
  const parts = subpath.split('/').filter(Boolean);
  if (parts.some((seg, idx) => seg.startsWith('.') && !(idx === 1 && seg === '.curated'))) {
    return false;
  }
  if (!source.read.some((p) => matchesFolderPattern(p, subpath))) return false;
  if (source.skip?.some((p) => matchesFolderPattern(p, subpath))) return false;
  return true;
}

let kettuReposCatalogCache: { readonly expiresAt: number; readonly items: readonly SkillMarketItem[] } | undefined;

const skillMarketCache = new Map<string, { readonly expiresAt: number; readonly state: SkillMarketState }>();
const skillDetailCache = new Map<string, { readonly expiresAt: number; readonly detail: SkillMarketDetail }>();

export function clearSkillMarketCacheForTests(): void {
  skillMarketCache.clear();
  skillDetailCache.clear();
  kettuReposCatalogCache = undefined;
}

export function inferSkillCategory(name: string, description: string): SkillMarketCategory {
  const haystack = `${name} ${description}`.toLowerCase();
  if (/(react|next|vue|svelte|frontend|web-design|tailwind|css|ui|ux|component)/u.test(haystack)) {
    return 'frontend';
  }
  if (/(pdf|docx|pptx|xlsx|word|excel|powerpoint|doc|markdown|slide|spreadsheet|writing)/u.test(haystack)) {
    return 'docs';
  }
  if (/(design|canvas|theme|poster|brand|visual|art|svg|color|palette|typography)/u.test(haystack)) {
    return 'design';
  }
  return 'dev';
}

function buildSkillsShUrl(repo: string, skillId: string): string {
  const cleanRepo = repo.replace(/^https?:\/\/github\.com\//iu, '').replace(/\.git$/iu, '').replace(/^\/+|\/+$/gu, '');
  const cleanSkill = skillId.trim().replace(/^\/+|\/+$/gu, '');
  return cleanSkill ? `${SKILLS_SH_ORIGIN}/${cleanRepo}/${encodeURIComponent(cleanSkill)}` : `${SKILLS_SH_ORIGIN}/${cleanRepo}`;
}

function buildGithubRepoUrl(repo: string): string {
  if (/^https?:\/\//iu.test(repo)) return repo;
  return `https://github.com/${repo.replace(/^\/+|\/+$/gu, '')}`;
}

/** 解析 skills.sh 在线搜索或榜单 API 返回的 JSON 为统一的 SkillMarketItem 列表。 */
export function parseSkillsShPayload(payload: unknown): SkillMarketItem[] {
  if (!isRecord(payload) || !Array.isArray(payload.skills)) return [];
  const items: SkillMarketItem[] = [];
  const seen = new Set<string>();
  for (const raw of payload.skills) {
    if (!isRecord(raw)) continue;
    const source = typeof raw.source === 'string' ? raw.source.trim() : '';
    const skillId = typeof raw.skillId === 'string' ? raw.skillId.trim() : '';
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : skillId;
    if (!source || !name || !/^[^/\s]+\/[^/\s]+$/u.test(source)) continue;
    const slug = skillId || name;
    const dedupeKey = `${source.toLowerCase()}:${slug.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const subpath = slug ? `skills/${slug}` : '';
    const builtin =
      BUILTIN_SKILL_BY_KEY.get(`${source.toLowerCase()}:${subpath.toLowerCase()}`) ??
      BUILTIN_SKILL_BY_KEY.get(`${source.toLowerCase()}:${name.toLowerCase()}`);
    const installs =
      typeof raw.installs === 'number' && Number.isFinite(raw.installs) && raw.installs >= 0
        ? Math.round(raw.installs)
        : undefined;
    const kettuRepo = KETTU_SKILL_REPO_BY_ID.get(source.toLowerCase());
    const isOfficial =
      raw.isOfficial === true || kettuRepo?.trust === 'official' || kettuRepo?.trust === 'verified' ? true : undefined;
    const publisher = kettuRepo?.publisher;
    const weeklyInstalls =
      Array.isArray(raw.weeklyInstalls) && raw.weeklyInstalls.every((v) => typeof v === 'number' && Number.isFinite(v))
        ? raw.weeklyInstalls.map((v) => Math.round(v))
        : undefined;
    const desc =
      (typeof raw.description === 'string' && raw.description.trim()) ||
      builtin?.description ||
      `${source} · ${name}`;

    items.push({
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `${source}/${slug}`,
      name,
      repo: source,
      ref: 'main',
      subpath: builtin?.subpath ?? subpath,
      skillId: slug,
      url: buildSkillsShUrl(source, slug),
      category: builtin?.category ?? inferSkillCategory(name, desc),
      description: desc,
      ...(builtin?.descZh ? { descZh: builtin.descZh } : {}),
      ...(builtin?.descEn ? { descEn: builtin.descEn } : {}),
      ...(installs !== undefined ? { installs } : {}),
      ...(isOfficial ? { isOfficial } : {}),
      ...(publisher ? { publisher } : {}),
      ...(weeklyInstalls && weeklyInstalls.length > 0 ? { weeklyInstalls } : {}),
    });
  }
  return items;
}

interface SkillsShLeaderboardResult {
  readonly items: SkillMarketItem[];
  readonly total?: number;
  readonly hasMore?: boolean;
  readonly page?: number;
}

/** 解析 skills.sh 榜单接口（/api/skills/{all-time|trending|hot}/{page}）返回结果。 */
export function parseSkillsShLeaderboardPayload(payload: unknown): SkillsShLeaderboardResult {
  const items = parseSkillsShPayload(payload);
  if (!isRecord(payload)) return { items };
  const total =
    typeof payload.total === 'number' && Number.isFinite(payload.total) ? Math.round(payload.total) : undefined;
  const hasMore = typeof payload.hasMore === 'boolean' ? payload.hasMore : undefined;
  const page = typeof payload.page === 'number' && Number.isFinite(payload.page) ? Math.round(payload.page) : undefined;
  return {
    items,
    ...(total !== undefined ? { total } : {}),
    ...(hasMore !== undefined ? { hasMore } : {}),
    ...(page !== undefined ? { page } : {}),
  };
}

async function fetchSkillsShLeaderboard(
  sort: SkillMarketSort,
  page: number,
  fetchImpl: FetchLike,
): Promise<SkillsShLeaderboardResult> {
  const safePage = Math.max(0, Math.floor(page));
  const url = `${SKILLS_SH_LEADERBOARD_ENDPOINT}/${encodeURIComponent(sort)}/${String(safePage)}`;
  const raw = await fetchTextCapped(url, fetchImpl);
  return parseSkillsShLeaderboardPayload(JSON.parse(raw));
}

async function fetchSkillsShSearch(
  query: string,
  limit: number,
  fetchImpl: FetchLike,
): Promise<SkillMarketItem[]> {
  const url = new URL(SKILLS_SH_SEARCH_ENDPOINT);
  url.searchParams.set('q', query);
  url.searchParams.set('limit', String(limit));
  const raw = await fetchTextCapped(url.toString(), fetchImpl);
  return parseSkillsShPayload(JSON.parse(raw));
}

async function fetchRepoSkills(source: SkillRepoSource, fetchImpl: FetchLike): Promise<SkillMarketItem[]> {
  const treeUrl = `https://api.github.com/repos/${source.repo}/git/trees/${encodeURIComponent(source.ref)}?recursive=1`;
  const rawTree = await fetchTextCapped(treeUrl, fetchImpl, 'application/vnd.github+json');
  const treeJson: unknown = JSON.parse(rawTree);
  if (!isRecord(treeJson) || !Array.isArray(treeJson.tree)) return [];

  const skillPaths: { readonly subpath: string; readonly rawPath: string; readonly folderName: string }[] = [];
  for (const node of treeJson.tree) {
    if (!isRecord(node) || node.type !== 'blob' || typeof node.path !== 'string') continue;
    let subpath: string;
    let folderName: string;
    if (node.path.toLowerCase() === 'skill.md') {
      subpath = '';
      folderName = source.repo.split('/').pop() ?? source.idPrefix;
    } else {
      const match = /^(.+)\/SKILL\.md$/iu.exec(node.path);
      if (!match) continue;
      subpath = match[1]!;
      folderName = subpath.split('/').pop() ?? subpath;
    }
    if (!isSkillSubpathAllowed(source, subpath)) continue;
    skillPaths.push({ subpath, rawPath: node.path, folderName });
  }

  const items: SkillMarketItem[] = [];
  const CONCURRENCY = 6;
  let rawGithubBlocked = false;
  for (let i = 0; i < skillPaths.length; i += CONCURRENCY) {
    const batch = skillPaths.slice(i, i + CONCURRENCY);
    let batchSuccess = 0;
    const resolved = await Promise.all(
      batch.map(async (entry): Promise<SkillMarketItem> => {
        const key = `${source.repo.toLowerCase()}:${entry.subpath.toLowerCase()}`;
        const builtin = BUILTIN_SKILL_BY_KEY.get(key);
        let name = builtin?.name ?? entry.folderName;
        let description = builtin?.description ?? '';

        if (!rawGithubBlocked) {
          try {
            const rawUrl = `https://raw.githubusercontent.com/${source.repo}/${encodeURIComponent(source.ref)}/${entry.rawPath}`;
            const md = await fetchTextCapped(rawUrl, fetchImpl, 'text/plain', SKILL_MD_FETCH_TIMEOUT_MS);
            const meta = parseSkillMarkdown(md, entry.folderName);
            if (meta.name) name = meta.name;
            if (meta.description) description = meta.description;
            batchSuccess++;
          } catch {
            // 单个 SKILL.md 抓取失败时保留目录名与内置简介
          }
        }

        const desc = description || builtin?.description || name;
        const isOfficial = source.trust === 'official' || source.trust === 'verified';
        return {
          id: `${source.idPrefix}:${name}`,
          name,
          repo: source.repo,
          ref: source.ref,
          subpath: entry.subpath,
          skillId: entry.folderName,
          url: buildSkillsShUrl(source.repo, entry.folderName),
          publisher: source.publisher,
          ...(isOfficial ? { isOfficial: true } : {}),
          category: builtin?.category ?? inferSkillCategory(name, desc),
          description: desc,
          ...(builtin?.descZh ? { descZh: builtin.descZh } : {}),
          ...(description ? { descEn: description } : builtin?.descEn ? { descEn: builtin.descEn } : {}),
        };
      }),
    );
    if (!rawGithubBlocked && batch.length > 0 && batchSuccess === 0) {
      rawGithubBlocked = true;
    }
    items.push(...resolved);
  }

  return items;
}

async function fetchKettuGitHubSkillsCatalog(fetchImpl: FetchLike): Promise<{
  readonly items: SkillMarketItem[];
  readonly errors: string[];
}> {
  const byRepoName = new Map<string, SkillMarketItem>();
  const errors: string[] = [];
  const REPO_PARALLEL = 4;

  for (let i = 0; i < KETTU_SKILL_REPOSITORIES.length; i += REPO_PARALLEL) {
    const batch = KETTU_SKILL_REPOSITORIES.slice(i, i + REPO_PARALLEL);
    const settled = await Promise.allSettled(batch.map((repo) => fetchRepoSkills(repo, fetchImpl)));
    for (const res of settled) {
      if (res.status === 'fulfilled') {
        for (const item of res.value) {
          const key = `${item.repo.toLowerCase()}:${item.name.toLowerCase()}`;
          if (!byRepoName.has(key)) byRepoName.set(key, item);
        }
      } else {
        errors.push(describeFetchError(res.reason));
      }
    }
  }
  return { items: [...byRepoName.values()], errors };
}

function filterSkillItemsByQuery(items: readonly SkillMarketItem[], query: string): SkillMarketItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  return items.filter((item) => {
    const hay = [item.name, item.repo, item.publisher, item.description, item.descZh, item.descEn]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

export async function fetchOnlineSkillMarket(options?: {
  readonly query?: string;
  readonly sort?: SkillMarketSort;
  readonly page?: number;
  readonly force?: boolean;
  readonly fetchImpl?: FetchLike;
  readonly getHttpProxy?: () => string | undefined;
}): Promise<SkillMarketState> {
  const cleanQuery = options?.query?.trim() ?? '';
  const sort: SkillMarketSort = options?.sort ?? 'all-time';
  const page = Math.max(0, Math.floor(options?.page ?? 0));
  const cacheKey = `${sort}:${String(page)}:${cleanQuery.toLowerCase()}`;
  const now = Date.now();
  if (!options?.force) {
    const cached = skillMarketCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.state;
    }
  }

  const fetchImpl: FetchLike = options?.fetchImpl ?? createProxyAwareFetch(options?.getHttpProxy);

  // 带关键词（>=2 字符）时：优先匹配已拉取的 Kettu 12 仓库目录并叠加 skills.sh 在线模糊检索
  if (cleanQuery.length >= 2) {
    const localHits = kettuReposCatalogCache ? filterSkillItemsByQuery(kettuReposCatalogCache.items, cleanQuery) : [];
    try {
      const searched = await fetchSkillsShSearch(cleanQuery, 60, fetchImpl);
      const seen = new Set(localHits.map((it) => `${it.repo.toLowerCase()}:${it.name.toLowerCase()}`));
      const merged = [...localHits];
      for (const item of searched) {
        const key = `${item.repo.toLowerCase()}:${item.name.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
      }
      const state: SkillMarketState = {
        items: merged,
        source: 'online',
        sort,
        query: cleanQuery,
        page: 0,
        hasMore: false,
        updatedAt: now,
      };
      skillMarketCache.set(cacheKey, { expiresAt: now + SKILL_MARKET_CACHE_TTL_MS, state });
      return state;
    } catch (error) {
      if (localHits.length > 0) {
        const state: SkillMarketState = {
          items: localHits,
          source: 'online',
          sort,
          query: cleanQuery,
          page: 0,
          hasMore: false,
          updatedAt: now,
        };
        skillMarketCache.set(cacheKey, { expiresAt: now + SKILL_MARKET_CACHE_TTL_MS, state });
        return state;
      }
      const detail = describeFetchError(error);
      return {
        items: BUILTIN_SKILL_MARKET,
        source: 'fallback',
        sort,
        query: cleanQuery,
        page: 0,
        hasMore: false,
        updatedAt: now,
        error: detail,
      };
    }
  }

  const errors: string[] = [];

  // 默认总榜首页（sort='all-time', page=0）：对齐 Kettu 主数据源，直接拉取 12 个官方/精选 GitHub 技能仓库
  if (sort === 'all-time' && page === 0) {
    if (!options?.force && kettuReposCatalogCache && kettuReposCatalogCache.expiresAt > now) {
      const state: SkillMarketState = {
        items: kettuReposCatalogCache.items,
        source: 'online',
        sort,
        page: 0,
        total: kettuReposCatalogCache.items.length,
        hasMore: false,
        updatedAt: now,
      };
      skillMarketCache.set(cacheKey, { expiresAt: now + SKILL_MARKET_CACHE_TTL_MS, state });
      return state;
    }

    const kettuCatalog = await fetchKettuGitHubSkillsCatalog(fetchImpl);
    errors.push(...kettuCatalog.errors);
    if (kettuCatalog.items.length > 0) {
      kettuReposCatalogCache = {
        expiresAt: now + SKILL_MARKET_CACHE_TTL_MS,
        items: kettuCatalog.items,
      };
      const state: SkillMarketState = {
        items: kettuCatalog.items,
        source: 'online',
        sort,
        page: 0,
        total: kettuCatalog.items.length,
        hasMore: false,
        updatedAt: now,
      };
      skillMarketCache.set(cacheKey, { expiresAt: now + SKILL_MARKET_CACHE_TTL_MS, state });
      return state;
    }
  }

  // 趋势/热门榜单、翻页或 GitHub API 限流时走 skills.sh 榜单接口
  try {
    const leaderboard = await fetchSkillsShLeaderboard(sort, page, fetchImpl);
    if (leaderboard.items.length > 0) {
      const state: SkillMarketState = {
        items: leaderboard.items,
        source: 'online',
        sort,
        page: leaderboard.page ?? page,
        ...(leaderboard.total !== undefined ? { total: leaderboard.total } : {}),
        ...(leaderboard.hasMore !== undefined ? { hasMore: leaderboard.hasMore } : {}),
        updatedAt: now,
      };
      skillMarketCache.set(cacheKey, { expiresAt: now + SKILL_MARKET_CACHE_TTL_MS, state });
      return state;
    }
  } catch (error) {
    errors.push(describeFetchError(error));
  }

  // 分页追加请求失败时不回退静态列表，保留报错
  if (page > 0) {
    return {
      items: [],
      source: 'fallback',
      sort,
      page,
      hasMore: false,
      updatedAt: now,
      ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    };
  }

  return {
    items: BUILTIN_SKILL_MARKET,
    source: 'fallback',
    sort,
    page: 0,
    hasMore: false,
    ...(cleanQuery ? { query: cleanQuery } : {}),
    updatedAt: now,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
  };
}

function stripSkillFrontmatter(
  markdown: string,
  fallbackName: string,
): {
  readonly description?: string;
  readonly body: string;
} {
  const meta = parseSkillMarkdown(markdown, fallbackName);
  const normalized = markdown.replace(/^\uFEFF/u, '');
  const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u.exec(normalized);
  const body = (match ? normalized.slice(match[0].length) : normalized).trim();
  return {
    ...(meta.description ? { description: meta.description } : {}),
    body,
  };
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/gu, '&')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&#x27;/giu, "'")
    .replace(/&nbsp;/gu, ' ');
}

/** 从 skills.sh 详情页 HTML 中提取摘要与 SKILL.md 渲染正文作为回退 Markdown。 */
export function extractSkillsShPageContent(html: string): {
  readonly description?: string;
  readonly markdown?: string;
} {
  const descMatch =
    /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/iu.exec(html) ??
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/iu.exec(html);
  const description = descMatch?.[1] ? decodeHtmlEntities(descMatch[1]).trim() : undefined;

  const proseOpen = /<div[^>]+class=["'][^"']*\bprose\b[^"']*["'][^>]*>/iu.exec(html);
  if (!proseOpen) {
    return { ...(description ? { description } : {}) };
  }
  const start = proseOpen.index + proseOpen[0].length;
  // 按 <div> 嵌套深度查找匹配的闭合标签
  let depth = 1;
  let cursor = start;
  const tagRe = /<\/?div\b[^>]*>/giu;
  tagRe.lastIndex = start;
  let end = -1;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null) {
    if (m[0].startsWith('</')) {
      depth--;
      if (depth === 0) {
        end = m.index;
        break;
      }
    } else if (!m[0].endsWith('/>')) {
      depth++;
    }
    cursor = tagRe.lastIndex;
  }
  const inner = end > start ? html.slice(start, end) : html.slice(start, Math.min(html.length, cursor + 8000));
  const converted = decodeHtmlEntities(
    inner
      .replace(/<script[\s\S]*?<\/script>/giu, '')
      .replace(/<style[\s\S]*?<\/style>/giu, '')
      .replace(/<pre[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/giu, '\n```\n$1\n```\n')
      .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/giu, '\n# $1\n')
      .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/giu, '\n## $1\n')
      .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/giu, '\n### $1\n')
      .replace(/<h4[^>]*>([\s\S]*?)<\/h4>/giu, '\n#### $1\n')
      .replace(/<li[^>]*>([\s\S]*?)<\/li>/giu, '\n- $1')
      .replace(/<code[^>]*>([\s\S]*?)<\/code>/giu, '`$1`')
      .replace(/<br\s*\/?>/giu, '\n')
      .replace(/<\/(?:p|div|ul|ol|blockquote|table|tr)>/giu, '\n\n')
      .replace(/<[^>]+>/gu, ''),
  )
    .replace(/\r\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();

  return {
    ...(description ? { description } : {}),
    ...(converted ? { markdown: converted } : {}),
  };
}

export interface FetchSkillMarketDetailOptions {
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly ref?: string;
  readonly subpath?: string;
  readonly skillId?: string;
  readonly url?: string;
  readonly installs?: number;
  readonly isOfficial?: boolean;
  readonly description?: string;
  readonly force?: boolean;
  readonly fetchImpl?: FetchLike;
  readonly getHttpProxy?: () => string | undefined;
}

/** 按需拉取 skills.sh 单个技能的完整 SKILL.md 与仓库详情。 */
export async function fetchSkillMarketDetail(options: FetchSkillMarketDetailOptions): Promise<SkillMarketDetail> {
  const repo = options.repo.trim();
  const ref = options.ref?.trim() || 'main';
  const skillSlug = options.skillId?.trim() || options.name.trim();
  const initialSubpath = (options.subpath ?? '').trim().replace(/^\/+|\/+$/gu, '');
  const url = options.url?.trim() || buildSkillsShUrl(repo, skillSlug);
  const repoUrl = buildGithubRepoUrl(repo);
  const installCommand = `npx skills add ${repo} --skill ${skillSlug}`;

  const cacheKey = `${repo.toLowerCase()}:${skillSlug.toLowerCase()}:${initialSubpath.toLowerCase()}`;
  const now = Date.now();
  if (!options.force) {
    const cached = skillDetailCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return {
        ...cached.detail,
        id: options.id,
        ...(options.installs !== undefined ? { installs: options.installs } : {}),
        ...(options.isOfficial !== undefined ? { isOfficial: options.isOfficial } : {}),
      };
    }
  }

  const fetchImpl: FetchLike = options.fetchImpl ?? createProxyAwareFetch(options.getHttpProxy);
  const isGithubRepo = /^[^/\s]+\/[^/\s]+$/u.test(repo);
  const errors: string[] = [];
  let resolvedSubpath = initialSubpath || `skills/${skillSlug}`;
  let resolvedDescription = options.description?.trim() ?? '';
  let resolvedMarkdown: string | undefined;

  if (isGithubRepo) {
    // 1. 优先尝试常见 raw.githubusercontent.com 路径（单次命中速度快）
    const candidateSubpaths = [
      ...new Set([initialSubpath, `skills/${skillSlug}`, skillSlug, ''].map((s) => s.replace(/^\/+|\/+$/gu, ''))),
    ];
    for (const candidate of candidateSubpaths) {
      const filePath = candidate ? `${candidate}/SKILL.md` : 'SKILL.md';
      const rawUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(ref)}/${filePath}`;
      try {
        const md = await fetchTextCapped(rawUrl, fetchImpl, 'text/plain', SKILL_MD_FETCH_TIMEOUT_MS);
        const parsed = stripSkillFrontmatter(md, options.name);
        resolvedSubpath = candidate;
        if (parsed.description) resolvedDescription = parsed.description;
        resolvedMarkdown = parsed.body || md.trim();
        break;
      } catch (err) {
        const msg = describeFetchError(err);
        if (!msg.includes('HTTP 404')) {
          errors.push(msg);
        }
      }
    }

    // 2. 常见路径未命中（例如位于自定义目录或默认分支为 master）时，查询 GitHub 仓库树精确定位 SKILL.md
    if (!resolvedMarkdown) {
      try {
        const treeUrl = `https://api.github.com/repos/${repo}/git/trees/HEAD?recursive=1`;
        const rawTree = await fetchTextCapped(treeUrl, fetchImpl, 'application/vnd.github+json', FETCH_TIMEOUT_MS);
        const treeJson: unknown = JSON.parse(rawTree);
        if (isRecord(treeJson) && Array.isArray(treeJson.tree)) {
          const allSkillFiles: { readonly subpath: string; readonly rawPath: string; readonly folder: string }[] = [];
          for (const node of treeJson.tree) {
            if (!isRecord(node) || node.type !== 'blob' || typeof node.path !== 'string') continue;
            if (/^SKILL\.md$/iu.test(node.path)) {
              allSkillFiles.push({ subpath: '', rawPath: node.path, folder: '' });
              continue;
            }
            const m = /^(.+)\/SKILL\.md$/iu.exec(node.path);
            if (!m) continue;
            const sp = m[1]!;
            const folder = sp.split('/').pop() ?? sp;
            allSkillFiles.push({ subpath: sp, rawPath: node.path, folder });
          }
          const lowerSlug = skillSlug.toLowerCase();
          const lowerName = options.name.toLowerCase();
          const matched =
            allSkillFiles.find((f) => f.folder.toLowerCase() === lowerSlug || f.folder.toLowerCase() === lowerName) ??
            allSkillFiles.find((f) => f.subpath.toLowerCase().endsWith(`/${lowerSlug}`)) ??
            (allSkillFiles.length === 1 ? allSkillFiles[0] : undefined);
          if (matched) {
            const rawUrl = `https://raw.githubusercontent.com/${repo}/HEAD/${matched.rawPath}`;
            const md = await fetchTextCapped(rawUrl, fetchImpl, 'text/plain', SKILL_MD_FETCH_TIMEOUT_MS);
            const parsed = stripSkillFrontmatter(md, options.name);
            resolvedSubpath = matched.subpath;
            if (parsed.description) resolvedDescription = parsed.description;
            resolvedMarkdown = parsed.body || md.trim();
          }
        }
      } catch (err) {
        errors.push(describeFetchError(err));
      }
    }
  }

  // 3. GitHub 限流或非标准目录时，回退抓取 skills.sh 详情页提取简介与渲染正文
  if (!resolvedMarkdown) {
    if (!/^https:\/\/skills\.sh\//iu.test(url)) {
      errors.push(`Blocked untrusted skill market detail URL: ${url}`);
    } else {
      try {
        const html = await fetchTextCapped(url, fetchImpl, 'text/html,application/xhtml+xml', FETCH_TIMEOUT_MS);
        const extracted = extractSkillsShPageContent(html);
        if (extracted.description && (!resolvedDescription || resolvedDescription === `${repo} · ${options.name}`)) {
          resolvedDescription = extracted.description;
        }
        if (extracted.markdown) {
          resolvedMarkdown = extracted.markdown;
        }
      } catch (err) {
        errors.push(describeFetchError(err));
      }
    }
  }

  const detail: SkillMarketDetail = {
    id: options.id,
    name: options.name,
    repo,
    ref,
    subpath: resolvedSubpath,
    skillId: skillSlug,
    url,
    repoUrl,
    description: resolvedDescription || `${repo} · ${options.name}`,
    ...(resolvedMarkdown ? { markdown: resolvedMarkdown } : {}),
    ...(options.installs !== undefined ? { installs: options.installs } : {}),
    ...(options.isOfficial ? { isOfficial: true } : {}),
    installCommand,
    ...(!resolvedMarkdown && errors.length > 0 ? { error: errors[0] } : {}),
  };

  if (resolvedMarkdown) {
    skillDetailCache.set(cacheKey, { expiresAt: now + SKILL_DETAIL_CACHE_TTL_MS, detail });
  }
  return detail;
}
