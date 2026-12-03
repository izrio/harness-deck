/**
 * 在线扩展市场服务（MCP 市场 + Agent 技能市场）：
 * - MCP 市场：实时对接 https://mcpmarket.com/zh（榜单与服务器详情页 + GitHub README），
 *   并在需要时兼容官方 MCP Registry API（https://registry.modelcontextprotocol.io/v0.1/servers）与离线精选兜底；
 *   所有外网请求均通过代理感知 fetch 发起，兼容 WSL2 与系统代理。
 * - 技能市场：实时对接 https://www.skills.sh/ 榜单 API（all-time / trending / hot）与在线模糊检索，
 *   并支持点击按需拉取 SKILL.md 与 skills.sh 详情；通过代理感知 fetch 发起请求，带 TTL 缓存与离线精选兜底。
 */
import type {
  McpMarketCategory,
  McpMarketDetail,
  McpMarketItem,
  McpMarketState,
  McpTransport,
  SkillMarketCategory,
  SkillMarketDetail,
  SkillMarketItem,
  SkillMarketSort,
  SkillMarketState,
} from '@harness-deck/shared';
import { createProxyAwareFetch, describeFetchError, type FetchLike } from '../providers/proxyFetch.ts';
import { parseSkillMarkdown } from './skillService.ts';

const MCP_MARKET_ORIGIN = 'https://mcpmarket.com';
const MCP_MARKET_ZH_URL = `${MCP_MARKET_ORIGIN}/zh`;
const MCP_MARKET_LEADERBOARD_URL = `${MCP_MARKET_ORIGIN}/zh/leaderboards`;
const MCP_MARKET_SERVERS_URL = `${MCP_MARKET_ORIGIN}/zh/server`;
const MCP_REGISTRY_ENDPOINTS = [
  'https://registry.modelcontextprotocol.io/v0.1/servers',
  'https://registry.modelcontextprotocol.io/v0/servers',
] as const;
const SKILLS_SH_ORIGIN = 'https://skills.sh';
const SKILLS_SH_SEARCH_ENDPOINT = `${SKILLS_SH_ORIGIN}/api/search`;
const SKILLS_SH_LEADERBOARD_ENDPOINT = `${SKILLS_SH_ORIGIN}/api/skills`;
const MCP_MARKET_CACHE_TTL_MS = 5 * 60 * 1000;
const MCP_DETAIL_CACHE_TTL_MS = 10 * 60 * 1000;
const SKILL_MARKET_CACHE_TTL_MS = 10 * 60 * 1000;
const SKILL_DETAIL_CACHE_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 12_000;
const SKILL_MD_FETCH_TIMEOUT_MS = 4_500;
const MAX_RESPONSE_BYTES = 1_500_000;
const USER_AGENT = 'Mozilla/5.0 (compatible; Halo-IDE-Extension/1.0)';

interface SkillRepoSource {
  readonly repo: string;
  readonly ref: string;
  readonly idPrefix: string;
}

const OFFICIAL_SKILL_REPOS: readonly SkillRepoSource[] = [
  { repo: 'anthropics/skills', ref: 'main', idPrefix: 'anthropic' },
  { repo: 'vercel-labs/agent-skills', ref: 'main', idPrefix: 'vercel' },
];

export const BUILTIN_SKILL_MARKET: readonly SkillMarketItem[] = [
  {
    id: 'anthropic:frontend-design',
    name: 'frontend-design',
    repo: 'anthropics/skills',
    ref: 'main',
    subpath: 'skills/frontend-design',
    category: 'frontend',
    description: 'Build distinctive, production-grade frontend interfaces',
    descZh: '构建高质感前端界面与组件，避免模板化视觉',
    descEn: 'Build distinctive, production-grade frontend interfaces',
  },
  {
    id: 'vercel:vercel-react-best-practices',
    name: 'vercel-react-best-practices',
    repo: 'vercel-labs/agent-skills',
    ref: 'main',
    subpath: 'skills/vercel-react-best-practices',
    category: 'frontend',
    description: 'React and Next.js performance and engineering best practices',
    descZh: 'React 与 Next.js 性能优化及工程最佳实践',
    descEn: 'React and Next.js performance and engineering best practices',
  },
  {
    id: 'vercel:web-design-guidelines',
    name: 'web-design-guidelines',
    repo: 'vercel-labs/agent-skills',
    ref: 'main',
    subpath: 'skills/web-design-guidelines',
    category: 'frontend',
    description: 'Review UI code against web accessibility and UX guidelines',
    descZh: '审查 Web 界面可访问性、交互与布局规范',
    descEn: 'Review UI code against web accessibility and UX guidelines',
  },
  {
    id: 'vercel:vercel-composition-patterns',
    name: 'vercel-composition-patterns',
    repo: 'vercel-labs/agent-skills',
    ref: 'main',
    subpath: 'skills/vercel-composition-patterns',
    category: 'frontend',
    description: 'Scalable React component composition patterns',
    descZh: '可扩展的 React 组件组合与状态设计模式',
    descEn: 'Scalable React component composition patterns',
  },
  {
    id: 'anthropic:mcp-builder',
    name: 'mcp-builder',
    repo: 'anthropics/skills',
    ref: 'main',
    subpath: 'skills/mcp-builder',
    category: 'dev',
    description: 'Design, implement, and test MCP servers cleanly',
    descZh: '按规范设计、实现并测试 MCP 服务器',
    descEn: 'Design, implement, and test MCP servers cleanly',
  },
  {
    id: 'anthropic:skill-creator',
    name: 'skill-creator',
    repo: 'anthropics/skills',
    ref: 'main',
    subpath: 'skills/skill-creator',
    category: 'dev',
    description: 'Author, refine, and evaluate new SKILL.md skills',
    descZh: '编写、精炼并评估新的 Agent SKILL.md 技能',
    descEn: 'Author, refine, and evaluate new SKILL.md skills',
  },
  {
    id: 'anthropic:web-artifacts-builder',
    name: 'web-artifacts-builder',
    repo: 'anthropics/skills',
    ref: 'main',
    subpath: 'skills/web-artifacts-builder',
    category: 'dev',
    description: 'Build interactive React + Tailwind web artifacts',
    descZh: '快速构建 React + Tailwind 交互式 Web 产物',
    descEn: 'Build interactive React + Tailwind web artifacts',
  },
  {
    id: 'anthropic:pdf',
    name: 'pdf',
    repo: 'anthropics/skills',
    ref: 'main',
    subpath: 'skills/pdf',
    category: 'docs',
    description: 'Extract, manipulate, and generate PDF documents',
    descZh: 'PDF 文本提取、合并拆分与文档生成',
    descEn: 'Extract, manipulate, and generate PDF documents',
  },
  {
    id: 'anthropic:docx',
    name: 'docx',
    repo: 'anthropics/skills',
    ref: 'main',
    subpath: 'skills/docx',
    category: 'docs',
    description: 'Create, edit, and review Word (.docx) documents',
    descZh: '创建、修改与批注 Word (.docx) 文档',
    descEn: 'Create, edit, and review Word (.docx) documents',
  },
  {
    id: 'anthropic:pptx',
    name: 'pptx',
    repo: 'anthropics/skills',
    ref: 'main',
    subpath: 'skills/pptx',
    category: 'docs',
    description: 'Create and edit PowerPoint (.pptx) presentations',
    descZh: '生成与编排 PowerPoint (.pptx) 演示文稿',
    descEn: 'Create and edit PowerPoint (.pptx) presentations',
  },
  {
    id: 'anthropic:canvas-design',
    name: 'canvas-design',
    repo: 'anthropics/skills',
    ref: 'main',
    subpath: 'skills/canvas-design',
    category: 'design',
    description: 'Create visual posters and graphic canvas designs',
    descZh: '海报、配图与平面视觉排版设计',
    descEn: 'Create visual posters and graphic canvas designs',
  },
  {
    id: 'anthropic:theme-factory',
    name: 'theme-factory',
    repo: 'anthropics/skills',
    ref: 'main',
    subpath: 'skills/theme-factory',
    category: 'design',
    description: 'Apply cohesive color palettes and typography themes',
    descZh: '为文档与演示产物应用统一主题配色与字体',
    descEn: 'Apply cohesive color palettes and typography themes',
  },
];

export const BUILTIN_MCP_MARKET: readonly McpMarketItem[] = [
  {
    id: 'context7',
    name: 'context7',
    transport: 'http',
    url: 'https://mcp.context7.com/mcp',
    category: 'dev',
    description: 'Fetch up-to-date documentation and code examples for libraries.',
    descZh: '实时检索主流开源库最新版本文档与代码示例。',
    descEn: 'Fetch up-to-date documentation and code examples for libraries.',
  },
  {
    id: 'github',
    name: 'github',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    envKeys: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
    needsConfig: true,
    category: 'dev',
    description: 'Manage GitHub repositories, issues, pull requests, and code search.',
    descZh: '管理 GitHub 仓库、Issue、Pull Request 与代码搜索。',
    descEn: 'Manage GitHub repositories, issues, pull requests, and code search.',
  },
  {
    id: 'filesystem',
    name: 'filesystem',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    category: 'dev',
    description: 'Read, write, and search local files within allowed directories.',
    descZh: '按目录权限安全读写与检索本地文件。',
    descEn: 'Read, write, and search local files within allowed directories.',
  },
  {
    id: 'git',
    name: 'git',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-git'],
    category: 'dev',
    description: 'Inspect Git status, commit history, branches, and diffs.',
    descZh: '读取 Git 状态、提交历史、分支与差异。',
    descEn: 'Inspect Git status, commit history, branches, and diffs.',
  },
  {
    id: 'sequential-thinking',
    name: 'sequential-thinking',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    category: 'dev',
    description: 'Structured step-by-step reasoning for complex problem solving.',
    descZh: '结构化分步推理，适合复杂问题拆解与方案验证。',
    descEn: 'Structured step-by-step reasoning for complex problem solving.',
  },
  {
    id: 'playwright',
    name: 'playwright',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    category: 'web',
    description: 'Browser automation, screenshots, and end-to-end UI inspection.',
    descZh: '自动化操控浏览器、页面截图与端到端交互验证。',
    descEn: 'Browser automation, screenshots, and end-to-end UI inspection.',
  },
  {
    id: 'fetch',
    name: 'fetch',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-fetch'],
    category: 'web',
    description: 'Fetch web pages and convert HTML content into clean Markdown.',
    descZh: '抓取网页正文并自动转换为精简 Markdown。',
    descEn: 'Fetch web pages and convert HTML content into clean Markdown.',
  },
  {
    id: 'brave-search',
    name: 'brave-search',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-brave-search'],
    envKeys: ['BRAVE_API_KEY'],
    needsConfig: true,
    category: 'web',
    description: 'Web and local search powered by the Brave Search API.',
    descZh: '通过 Brave Search API 执行实时网页与本地信息检索。',
    descEn: 'Web and local search powered by the Brave Search API.',
  },
  {
    id: 'memory',
    name: 'memory',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    category: 'data',
    description: 'Persistent knowledge-graph memory across sessions.',
    descZh: '基于本地知识图谱跨会话持久记录实体与关系。',
    descEn: 'Persistent knowledge-graph memory across sessions.',
  },
  {
    id: 'postgres',
    name: 'postgres',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-postgres', 'postgresql://localhost/mydb'],
    needsConfig: true,
    category: 'data',
    description: 'Inspect schemas and run read-only SQL queries on PostgreSQL.',
    descZh: '只读查询 PostgreSQL 表结构与 SQL 数据。',
    descEn: 'Inspect schemas and run read-only SQL queries on PostgreSQL.',
  },
  {
    id: 'sqlite',
    name: 'sqlite',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-sqlite'],
    category: 'data',
    description: 'Query and inspect local SQLite databases.',
    descZh: '本地 SQLite 数据库表结构查看与 SQL 查询分析。',
    descEn: 'Query and inspect local SQLite databases.',
  },
  {
    id: 'figma',
    name: 'figma',
    transport: 'http',
    url: 'https://mcp.figma.com/mcp',
    category: 'collab',
    description: 'Inspect Figma frames, design tokens, and component hierarchies.',
    descZh: '读取 Figma 设计稿节点、样式变量与组件结构。',
    descEn: 'Inspect Figma frames, design tokens, and component hierarchies.',
  },
  {
    id: 'linear',
    name: 'linear',
    transport: 'http',
    url: 'https://mcp.linear.app/mcp',
    category: 'collab',
    description: 'Browse and update Linear issues, projects, and cycles.',
    descZh: '读取和更新 Linear 项目、Issue 与研发周期。',
    descEn: 'Browse and update Linear issues, projects, and cycles.',
  },
  {
    id: 'notion',
    name: 'notion',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@notionhq/notion-mcp-server'],
    envKeys: ['NOTION_TOKEN'],
    needsConfig: true,
    category: 'collab',
    description: 'Search, read, and update Notion pages and databases.',
    descZh: '搜索、阅读并同步更新 Notion 文档与数据库。',
    descEn: 'Search, read, and update Notion pages and databases.',
  },
];

const BUILTIN_SKILL_BY_KEY = new Map<string, SkillMarketItem>(
  BUILTIN_SKILL_MARKET.flatMap((item): [string, SkillMarketItem][] => [
    [`${item.repo.toLowerCase()}:${item.subpath.toLowerCase()}`, item],
    [`${item.repo.toLowerCase()}:${item.name.toLowerCase()}`, item],
  ]),
);
const BUILTIN_MCP_BY_NAME = new Map<string, McpMarketItem>(
  BUILTIN_MCP_MARKET.map((item) => [item.name.toLowerCase(), item]),
);

const mcpMarketCache = new Map<string, { readonly expiresAt: number; readonly state: McpMarketState }>();
let mcpMarketCatalogCache: { readonly expiresAt: number; readonly items: readonly McpMarketItem[]; readonly total?: number } | undefined;
const mcpDetailCache = new Map<string, { readonly expiresAt: number; readonly detail: McpMarketDetail }>();
const skillMarketCache = new Map<string, { readonly expiresAt: number; readonly state: SkillMarketState }>();
const skillDetailCache = new Map<string, { readonly expiresAt: number; readonly detail: SkillMarketDetail }>();

export function clearMarketCacheForTests(): void {
  mcpMarketCache.clear();
  mcpMarketCatalogCache = undefined;
  mcpDetailCache.clear();
  skillMarketCache.clear();
  skillDetailCache.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function fetchTextCapped(
  url: string,
  fetchImpl: FetchLike,
  accept = 'application/json',
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<string> {
  const response = await fetchImpl(url, {
    headers: { Accept: accept, 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${String(response.status)}`);
  }
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
    throw new Error('response too large');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new Error('response too large');
  }
  return text;
}

export function inferMcpCategory(name: string, description: string): McpMarketCategory {
  const haystack = `${name} ${description}`.toLowerCase();
  if (/(figma|linear|notion|slack|jira|discord|trello|asana|calendar|mail|gmail|confluence|lark|feishu)/u.test(haystack)) {
    return 'collab';
  }
  if (/(postgres|mysql|sqlite|mongo|redis|supabase|snowflake|bigquery|clickhouse|database|sql|memory|graph|qdrant|pinecone|elastic)/u.test(haystack)) {
    return 'data';
  }
  if (/(playwright|puppeteer|browser|crawl|scrape|search|brave|exa|tavily|firecrawl|fetch|web|http|youtube|maps)/u.test(haystack)) {
    return 'web';
  }
  return 'dev';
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

function shortMcpSlug(rawName: string): string {
  const trimmed = rawName.trim();
  const slashIdx = trimmed.lastIndexOf('/');
  const base = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  return base.replace(/^@[^/]+\//u, '').trim() || trimmed;
}

function normalizeMarketId(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 80) || 'mcp-server'
  );
}

/** 解析官方 MCP Registry API 返回的 JSON 为统一的 McpMarketItem 列表。 */
export function parseMcpRegistryPayload(payload: unknown): McpMarketItem[] {
  if (!isRecord(payload) || !Array.isArray(payload.servers)) return [];

  const deduped = new Map<string, McpMarketItem>();
  for (const rawEntry of payload.servers) {
    if (!isRecord(rawEntry)) continue;
    const server = isRecord(rawEntry.server) ? rawEntry.server : rawEntry;
    const meta = isRecord(rawEntry._meta) ? rawEntry._meta : undefined;
    const officialMeta =
      meta && isRecord(meta['io.modelcontextprotocol.registry/official'])
        ? meta['io.modelcontextprotocol.registry/official']
        : undefined;
    if (officialMeta && officialMeta.isLatest === false) continue;

    const fullName = typeof server.name === 'string' ? server.name.trim() : '';
    if (!fullName) continue;
    const slug = shortMcpSlug(fullName);
    const id = normalizeMarketId(slug);
    if (deduped.has(id)) continue;

    const description = typeof server.description === 'string' ? server.description.trim() : '';
    const version = typeof server.version === 'string' ? server.version.trim() : undefined;
    const repositoryUrl =
      isRecord(server.repository) && typeof server.repository.url === 'string'
        ? server.repository.url.trim()
        : undefined;

    let transport: McpTransport | undefined;
    let url: string | undefined;
    let command: string | undefined;
    let args: string[] | undefined;
    let envKeys: string[] | undefined;
    let needsConfig = false;

    // 1. 优先检查远程 HTTP / SSE 端点
    if (Array.isArray(server.remotes)) {
      for (const remote of server.remotes) {
        if (!isRecord(remote) || typeof remote.url !== 'string') continue;
        const remoteUrl = remote.url.trim();
        if (!/^https?:\/\/\S+/iu.test(remoteUrl)) continue;
        const rawType = typeof remote.type === 'string' ? remote.type.toLowerCase() : '';
        transport = rawType === 'sse' ? 'sse' : 'http';
        url = remoteUrl;
        if (/\{[^}]+\}/u.test(remoteUrl)) needsConfig = true;
        if (Array.isArray(remote.headers)) {
          const hasRequiredHeader = remote.headers.some(
            (h) => isRecord(h) && (h.isRequired === true || h.isSecret === true),
          );
          if (hasRequiredHeader) needsConfig = true;
        }
        break;
      }
    }

    // 2. 否则解析本地安装包（npm / pypi / oci）
    if (!transport && Array.isArray(server.packages)) {
      for (const pkg of server.packages) {
        if (!isRecord(pkg)) continue;
        const identifier = typeof pkg.identifier === 'string' ? pkg.identifier.trim() : '';
        if (!identifier) continue;
        const registryType =
          typeof pkg.registryType === 'string'
            ? pkg.registryType.toLowerCase()
            : typeof pkg.registry_type === 'string'
              ? pkg.registry_type.toLowerCase()
              : '';
        if (registryType === 'npm') {
          transport = 'stdio';
          command = 'npx';
          args = ['-y', identifier];
        } else if (registryType === 'pypi') {
          transport = 'stdio';
          command = 'uvx';
          args = [identifier];
        } else if (registryType === 'oci') {
          transport = 'stdio';
          command = 'docker';
          args = ['run', '-i', '--rm', identifier];
        } else {
          continue;
        }

        const rawEnv = Array.isArray(pkg.environmentVariables)
          ? pkg.environmentVariables
          : Array.isArray(pkg.environment_variables)
            ? pkg.environment_variables
            : [];
        const keys: string[] = [];
        for (const ev of rawEnv) {
          if (!isRecord(ev) || typeof ev.name !== 'string') continue;
          const k = ev.name.trim();
          if (k) keys.push(k);
          if (ev.isRequired === true || ev.isSecret === true) needsConfig = true;
        }
        if (keys.length > 0) {
          envKeys = keys;
          needsConfig = true;
        }
        break;
      }
    }

    if (!transport) continue;

    const builtin = BUILTIN_MCP_BY_NAME.get(slug.toLowerCase()) ?? BUILTIN_MCP_BY_NAME.get(id);
    const desc = description || builtin?.description || fullName;

    deduped.set(id, {
      id,
      name: slug,
      transport,
      ...(command ? { command } : {}),
      ...(args && args.length > 0 ? { args } : {}),
      ...(envKeys && envKeys.length > 0 ? { envKeys } : {}),
      ...(url ? { url } : {}),
      ...(needsConfig ? { needsConfig: true } : {}),
      category: builtin?.category ?? inferMcpCategory(slug, desc),
      description: desc,
      ...(builtin?.descZh ? { descZh: builtin.descZh } : {}),
      ...(description ? { descEn: description } : builtin?.descEn ? { descEn: builtin.descEn } : {}),
      ...(version ? { version } : {}),
      ...(repositoryUrl ? { repositoryUrl } : {}),
    });
  }

  return [...deduped.values()];
}

function mapMcpMarketCategory(categorySlug: string | undefined, name: string, description: string): McpMarketCategory {
  const slug = (categorySlug ?? '').toLowerCase();
  if (/(?:^|-)(web-scraping|scraping|browser|search|crawl|network|fetch)(?:-|$)/u.test(slug)) return 'web';
  if (/(?:^|-)(developer|api|devops|deployment|security|testing|code|cli|version-control)(?:-|$)/u.test(slug)) return 'dev';
  if (/(?:^|-)(data|database|databases|analytics|monitoring|finance|ml|ai|memory|storage)(?:-|$)/u.test(slug)) return 'data';
  if (/(?:^|-)(productivity|workflow|content|learning|documentation|communication|design|collab|marketing|social)(?:-|$)/u.test(slug)) return 'collab';
  return inferMcpCategory(name, description);
}

function extractNextRscText(html: string): string {
  const chunks: string[] = [];
  const re = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    try {
      const parsed: unknown = JSON.parse(`"${m[1]!}"`);
      if (typeof parsed === 'string') chunks.push(parsed);
    } catch {
      // 忽略无法解析的片段
    }
  }
  return chunks.join('');
}

function extractBalancedJsonObject(text: string, openBraceIdx: number): { readonly raw: string; readonly endIdx: number } | undefined {
  if (text[openBraceIdx] !== '{') return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openBraceIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return { raw: text.slice(openBraceIdx, i + 1), endIdx: i + 1 };
      }
    }
  }
  return undefined;
}

function convertRawMcpMarketTool(raw: Record<string, unknown>): McpMarketItem | undefined {
  const slug = typeof raw.slug === 'string' ? raw.slug.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!slug || !name) return undefined;

  const id = normalizeMarketId(slug);
  const baseSlug = slug.replace(/-\d+$/u, '').toLowerCase();
  const builtin =
    BUILTIN_MCP_BY_NAME.get(name.toLowerCase()) ??
    BUILTIN_MCP_BY_NAME.get(id) ??
    BUILTIN_MCP_BY_NAME.get(baseSlug);

  const rawDesc = typeof raw.description === 'string' ? raw.description.trim() : '';
  const description = rawDesc || builtin?.description || name;
  const categorySlug = typeof raw.categorySlug === 'string' ? raw.categorySlug.trim() : undefined;
  const stars =
    typeof raw.github_stars === 'number' && Number.isFinite(raw.github_stars) && raw.github_stars >= 0
      ? Math.round(raw.github_stars)
      : undefined;
  const npmPackage = typeof raw.npm_package === 'string' && raw.npm_package.trim() ? raw.npm_package.trim() : undefined;
  const rawMcpUrl = typeof raw.mcpUrl === 'string' ? raw.mcpUrl.trim() : '';
  const validMcpUrl = /^https?:\/\/\S+/iu.test(rawMcpUrl) ? rawMcpUrl : undefined;
  const owner = isRecord(raw.owner) ? raw.owner : undefined;
  const author = typeof owner?.name === 'string' && owner.name.trim() ? owner.name.trim() : undefined;
  const rawGithub = typeof raw.github === 'string' ? raw.github.trim() : '';
  const repositoryUrl = /^https?:\/\/github\.com\/[^/\s]+\/[^/\s]+/iu.test(rawGithub)
    ? rawGithub
    : builtin?.repositoryUrl;
  const marketUrl = `${MCP_MARKET_ORIGIN}/zh/server/${encodeURIComponent(slug)}`;

  let transport: McpTransport = 'stdio';
  let command: string | undefined;
  let args: readonly string[] | undefined;
  let url: string | undefined;
  let envKeys: readonly string[] | undefined;
  let needsConfig = false;

  if (validMcpUrl) {
    transport = 'http';
    url = validMcpUrl;
  } else if (npmPackage) {
    transport = 'stdio';
    command = 'npx';
    args = ['-y', npmPackage];
    if (builtin?.envKeys && builtin.envKeys.length > 0) {
      envKeys = builtin.envKeys;
      needsConfig = true;
    }
  } else if (builtin) {
    transport = builtin.transport;
    command = builtin.command;
    args = builtin.args;
    url = builtin.url;
    envKeys = builtin.envKeys;
    needsConfig = Boolean(builtin.needsConfig);
  } else {
    transport = 'stdio';
    needsConfig = true;
  }

  return {
    id,
    name,
    slug,
    marketUrl,
    transport,
    ...(command ? { command } : {}),
    ...(args && args.length > 0 ? { args } : {}),
    ...(envKeys && envKeys.length > 0 ? { envKeys } : {}),
    ...(url ? { url } : {}),
    ...(needsConfig ? { needsConfig: true } : {}),
    category: builtin?.category ?? mapMcpMarketCategory(categorySlug, name, description),
    description,
    ...(builtin?.descZh ? { descZh: builtin.descZh } : {}),
    ...(rawDesc ? { descEn: rawDesc } : builtin?.descEn ? { descEn: builtin.descEn } : {}),
    ...(repositoryUrl ? { repositoryUrl } : {}),
    ...(author ? { author } : {}),
    ...(stars !== undefined ? { stars } : {}),
    ...(npmPackage ? { npmPackage } : {}),
  };
}

/** 从 https://mcpmarket.com/zh 页面（榜单或服务器目录）的 Next.js RSC 数据中解析 MCP 服务器列表。 */
export function parseMcpMarketHtml(html: string): { readonly items: McpMarketItem[]; readonly total?: number } {
  const rsc = extractNextRscText(html);
  const scanTarget = rsc.length > 0 ? rsc : html;
  const totalMatch = /"totalItems"\s*:\s*(\d+)/u.exec(scanTarget);
  const total = totalMatch ? Number(totalMatch[1]) : undefined;

  const deduped = new Map<string, McpMarketItem>();
  const addCandidate = (raw: unknown) => {
    if (!isRecord(raw)) return;
    const item = convertRawMcpMarketTool(raw);
    if (!item || deduped.has(item.id)) return;
    deduped.set(item.id, item);
  };

  // 1. 优先解析 /zh/leaderboards 中的 {"tool":{...}} 条目（含 npm_package 与 github_stars）
  let cursor = 0;
  while (cursor < scanTarget.length) {
    const idx = scanTarget.indexOf('"tool":{', cursor);
    if (idx < 0) break;
    const obj = extractBalancedJsonObject(scanTarget, idx + 7);
    if (!obj) {
      cursor = idx + 8;
      continue;
    }
    try {
      addCandidate(JSON.parse(obj.raw));
    } catch {
      // 跳过非标准 JSON 片段
    }
    cursor = obj.endIdx;
  }

  // 2. 兼容 /zh/server 目录页的 tools 数组条目（包含 "type":"server"）
  if (deduped.size === 0) {
    const serverRe = /\{"id":\d+,"name":"(?:[^"\\]|\\.)+","slug":"(?:[^"\\]|\\.)+"/gu;
    let m: RegExpExecArray | null;
    while ((m = serverRe.exec(scanTarget)) !== null) {
      const obj = extractBalancedJsonObject(scanTarget, m.index);
      if (!obj) continue;
      try {
        const parsed: unknown = JSON.parse(obj.raw);
        if (isRecord(parsed) && (parsed.type === 'server' || typeof parsed.github_stars === 'number')) {
          addCandidate(parsed);
        }
      } catch {
        // 忽略
      }
      serverRe.lastIndex = obj.endIdx;
    }
  }

  return {
    items: [...deduped.values()],
    ...(total !== undefined && Number.isFinite(total) ? { total } : {}),
  };
}

function filterMcpItemsByQuery(items: readonly McpMarketItem[], query: string): McpMarketItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  return items.filter(
    (entry) =>
      entry.name.toLowerCase().includes(q) ||
      entry.id.toLowerCase().includes(q) ||
      (entry.slug?.toLowerCase().includes(q) ?? false) ||
      entry.description.toLowerCase().includes(q) ||
      (entry.descZh?.toLowerCase().includes(q) ?? false) ||
      (entry.descEn?.toLowerCase().includes(q) ?? false) ||
      (entry.author?.toLowerCase().includes(q) ?? false) ||
      (entry.npmPackage?.toLowerCase().includes(q) ?? false),
  );
}

async function fetchMcpMarketCatalogFromSite(fetchImpl: FetchLike): Promise<{
  readonly items: McpMarketItem[];
  readonly total?: number;
  readonly registryJsonFallback?: McpMarketItem[];
}> {
  const urls = [MCP_MARKET_LEADERBOARD_URL, MCP_MARKET_SERVERS_URL];
  let lastError: unknown;
  for (const targetUrl of urls) {
    try {
      const raw = await fetchTextCapped(targetUrl, fetchImpl, 'text/html,application/xhtml+xml,application/json');
      const trimmed = raw.trim();
      if (trimmed.startsWith('{')) {
        // 兼容直接返回官方 Registry JSON 的测试桩或镜像
        const registryItems = parseMcpRegistryPayload(JSON.parse(trimmed));
        if (registryItems.length > 0) {
          return { items: registryItems, registryJsonFallback: registryItems };
        }
      }
      const parsed = parseMcpMarketHtml(raw);
      if (parsed.items.length > 0) {
        return parsed;
      }
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'mcpmarket.com unavailable'));
}

async function fetchMcpRegistryFallback(query: string, fetchImpl: FetchLike): Promise<McpMarketItem[]> {
  let lastError: unknown;
  for (const endpoint of MCP_REGISTRY_ENDPOINTS) {
    const url = new URL(endpoint);
    url.searchParams.set('limit', '40');
    if (query) {
      url.searchParams.set('search', query);
    }
    try {
      const raw = await fetchTextCapped(url.toString(), fetchImpl);
      return parseMcpRegistryPayload(JSON.parse(raw));
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'MCP registry unavailable'));
}

export async function fetchOnlineMcpMarket(options?: {
  readonly query?: string;
  readonly force?: boolean;
  readonly fetchImpl?: FetchLike;
  readonly getHttpProxy?: () => string | undefined;
}): Promise<McpMarketState> {
  const cleanQuery = options?.query?.trim() ?? '';
  const cacheKey = cleanQuery.toLowerCase();
  const now = Date.now();
  if (!options?.force) {
    const cached = mcpMarketCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.state;
    }
  }

  const fetchImpl: FetchLike = options?.fetchImpl ?? createProxyAwareFetch(options?.getHttpProxy);
  const errors: string[] = [];

  try {
    let catalogItems: readonly McpMarketItem[] = [];
    let catalogTotal: number | undefined;
    let wasRegistryJson = false;
    let anyUpstreamSucceeded = false;

    if (!options?.force && mcpMarketCatalogCache && mcpMarketCatalogCache.expiresAt > now) {
      catalogItems = mcpMarketCatalogCache.items;
      catalogTotal = mcpMarketCatalogCache.total;
      anyUpstreamSucceeded = true;
    } else {
      try {
        const siteRes = await fetchMcpMarketCatalogFromSite(fetchImpl);
        catalogItems = siteRes.items;
        catalogTotal = siteRes.total;
        wasRegistryJson = Boolean(siteRes.registryJsonFallback);
        anyUpstreamSucceeded = true;
        if (!wasRegistryJson) {
          mcpMarketCatalogCache = {
            expiresAt: now + MCP_MARKET_CACHE_TTL_MS,
            items: catalogItems,
            ...(catalogTotal !== undefined ? { total: catalogTotal } : {}),
          };
        }
      } catch (err) {
        errors.push(describeFetchError(err));
      }
    }

    let items: McpMarketItem[] = [];
    if (wasRegistryJson) {
      items = [...catalogItems];
    } else if (cleanQuery) {
      const matched = filterMcpItemsByQuery(catalogItems, cleanQuery);
      items = [...matched];
      // 榜单前 100 项未充分命中时补充检索官方 MCP Registry，确保长尾 MCP 也能搜到
      if (items.length < 5) {
        try {
          const extra = await fetchMcpRegistryFallback(cleanQuery, fetchImpl);
          anyUpstreamSucceeded = true;
          const seen = new Set(items.map((it) => it.id));
          for (const it of extra) {
            if (seen.has(it.id)) continue;
            seen.add(it.id);
            items.push(it);
          }
        } catch (err) {
          errors.push(describeFetchError(err));
        }
      }
    } else if (catalogItems.length > 0) {
      const seen = new Set<string>();
      for (const item of catalogItems) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
      for (const item of BUILTIN_MCP_MARKET) {
        const already =
          seen.has(item.id) ||
          items.some((existing) => existing.name.toLowerCase() === item.name.toLowerCase());
        if (already) continue;
        seen.add(item.id);
        items.push(item);
      }
    } else {
      // mcpmarket.com 不可用时回退官方 MCP Registry
      const registryItems = await fetchMcpRegistryFallback(cleanQuery, fetchImpl);
      anyUpstreamSucceeded = true;
      const seen = new Set<string>();
      for (const item of registryItems) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
      for (const item of BUILTIN_MCP_MARKET) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
    }

    if (!anyUpstreamSucceeded && errors.length > 0) {
      throw new Error(errors.join('; '));
    }

    const state: McpMarketState = {
      items,
      source: 'online',
      ...(cleanQuery ? { query: cleanQuery } : {}),
      ...(catalogTotal !== undefined && !cleanQuery ? { total: catalogTotal } : {}),
      updatedAt: now,
    };
    mcpMarketCache.set(cacheKey, { expiresAt: now + MCP_MARKET_CACHE_TTL_MS, state });
    return state;
  } catch (error) {
    const detail = describeFetchError(error);
    return {
      items: BUILTIN_MCP_MARKET,
      source: 'fallback',
      ...(cleanQuery ? { query: cleanQuery } : {}),
      updatedAt: now,
      error: detail,
    };
  }
}

/** 从 mcpmarket.com 服务器详情页 HTML 中提取 GitHub 仓库、NPM 包名、官网、功能清单与 FAQ。 */
export function parseMcpMarketDetailHtml(html: string): {
  readonly githubUrl?: string;
  readonly npmPackage?: string;
  readonly websiteUrl?: string;
  readonly description?: string;
  readonly features?: readonly string[];
  readonly faqMarkdown?: string;
} {
  const rsc = extractNextRscText(html);
  const scan = rsc.length > 0 ? rsc : html;

  const ghMatch = /"githubUrl"\s*:\s*"(https:\/\/github\.com\/[^"]+)"/u.exec(scan);
  const githubUrl = ghMatch?.[1]?.trim();

  const npmMatch = /"npmUrl"\s*:\s*"https:\/\/www\.npmjs\.com\/package\/([^"]+)"/u.exec(scan);
  let npmPackage: string | undefined;
  if (npmMatch?.[1]) {
    try {
      npmPackage = decodeURIComponent(npmMatch[1]).trim() || undefined;
    } catch {
      npmPackage = npmMatch[1].trim() || undefined;
    }
  }

  let websiteUrl: string | undefined;
  let description: string | undefined;
  let features: string[] | undefined;
  const faqLines: string[] = [];

  const ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/giu;
  let ldMatch: RegExpExecArray | null;
  while ((ldMatch = ldRe.exec(html)) !== null) {
    try {
      const json: unknown = JSON.parse(ldMatch[1]!);
      if (!isRecord(json)) continue;
      if (json['@type'] === 'SoftwareApplication') {
        if (typeof json.description === 'string' && json.description.trim()) {
          description = json.description.trim();
        }
        if (typeof json.url === 'string' && /^https?:\/\//iu.test(json.url.trim())) {
          websiteUrl = json.url.trim();
        }
        if (Array.isArray(json.featureList)) {
          const list = json.featureList
            .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
            .map((f) => f.trim());
          if (list.length > 0) features = list;
        }
      } else if (json['@type'] === 'FAQPage' && Array.isArray(json.mainEntity)) {
        for (const q of json.mainEntity) {
          if (!isRecord(q) || typeof q.name !== 'string') continue;
          const answer = isRecord(q.acceptedAnswer) && typeof q.acceptedAnswer.text === 'string'
            ? q.acceptedAnswer.text.trim()
            : '';
          if (answer) {
            faqLines.push(`### ${q.name.trim()}\n\n${answer}`);
          }
        }
      }
    } catch {
      // 忽略无效 JSON-LD
    }
  }

  return {
    ...(githubUrl ? { githubUrl } : {}),
    ...(npmPackage ? { npmPackage } : {}),
    ...(websiteUrl ? { websiteUrl } : {}),
    ...(description ? { description } : {}),
    ...(features ? { features } : {}),
    ...(faqLines.length > 0 ? { faqMarkdown: faqLines.join('\n\n') } : {}),
  };
}

/** 尝试从 GitHub README.md 的 mcpServers JSON 代码块中提取启动命令 / 远程 URL / 环境变量。 */
export function extractMcpConfigFromReadme(markdown: string): {
  readonly transport?: McpTransport;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly envKeys?: readonly string[];
} {
  const codeBlockRe = /```(?:json|jsonc)?\s*\n([\s\S]*?)```/giu;
  let m: RegExpExecArray | null;
  while ((m = codeBlockRe.exec(markdown)) !== null) {
    const rawBlock = m[1]?.trim();
    if (!rawBlock || !rawBlock.includes('mcpServers')) continue;
    // 清理常见尾逗号与单行注释以便 JSON.parse
    const cleaned = rawBlock
      .replace(/^\s*\/\/.*$/gmu, '')
      .replace(/,\s*([}\]])/gu, '$1');
    try {
      const parsed: unknown = JSON.parse(cleaned);
      if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) continue;
      for (const entry of Object.values(parsed.mcpServers)) {
        if (!isRecord(entry)) continue;
        const rawUrl =
          typeof entry.url === 'string'
            ? entry.url.trim()
            : typeof entry.serverUrl === 'string'
              ? entry.serverUrl.trim()
              : '';
        if (/^https?:\/\/\S+/iu.test(rawUrl)) {
          const rawType = typeof entry.type === 'string' ? entry.type.toLowerCase() : '';
          return {
            transport: rawType === 'sse' ? 'sse' : 'http',
            url: rawUrl,
          };
        }
        if (typeof entry.command === 'string' && entry.command.trim()) {
          const args = Array.isArray(entry.args)
            ? entry.args.filter((a): a is string => typeof a === 'string')
            : [];
          const envKeys = isRecord(entry.env)
            ? Object.keys(entry.env).filter((k) => k.trim().length > 0)
            : [];
          return {
            transport: 'stdio',
            command: entry.command.trim(),
            ...(args.length > 0 ? { args } : {}),
            ...(envKeys.length > 0 ? { envKeys } : {}),
          };
        }
      }
    } catch {
      // 跳过非合法 JSON 块
    }
  }
  return {};
}

export interface FetchMcpMarketDetailOptions {
  readonly id: string;
  readonly name: string;
  readonly slug?: string;
  readonly marketUrl?: string;
  readonly repositoryUrl?: string;
  readonly npmPackage?: string;
  readonly author?: string;
  readonly stars?: number;
  readonly version?: string;
  readonly transport: McpTransport;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly envKeys?: readonly string[];
  readonly url?: string;
  readonly needsConfig?: boolean;
  readonly description?: string;
  readonly force?: boolean;
  readonly fetchImpl?: FetchLike;
  readonly getHttpProxy?: () => string | undefined;
}

/** 按需拉取 mcpmarket.com 服务器详情页与 GitHub README，自动补全安装命令与配置说明。 */
export async function fetchMcpMarketDetail(
  options: FetchMcpMarketDetailOptions,
): Promise<McpMarketDetail> {
  const slug = options.slug?.trim();
  const marketUrl =
    options.marketUrl?.trim() ||
    (slug ? `${MCP_MARKET_ORIGIN}/zh/server/${encodeURIComponent(slug)}` : MCP_MARKET_ZH_URL);
  const cacheKey = `${(slug || options.id).toLowerCase()}:${marketUrl.toLowerCase()}`;
  const now = Date.now();
  if (!options.force) {
    const cached = mcpDetailCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return {
        ...cached.detail,
        id: options.id,
        ...(options.stars !== undefined ? { stars: options.stars } : {}),
      };
    }
  }

  const fetchImpl: FetchLike = options.fetchImpl ?? createProxyAwareFetch(options.getHttpProxy);
  const errors: string[] = [];

  let repositoryUrl = options.repositoryUrl?.trim();
  let npmPackage = options.npmPackage?.trim();
  let websiteUrl: string | undefined;
  let description = options.description?.trim() ?? '';
  let features: readonly string[] | undefined;
  let faqMarkdown: string | undefined;

  // 1. 拉取 mcpmarket.com 详情页（含 GitHub / NPM / 工具清单 / FAQ）
  if (slug || marketUrl.startsWith(`${MCP_MARKET_ORIGIN}/`)) {
    try {
      const html = await fetchTextCapped(marketUrl, fetchImpl, 'text/html,application/xhtml+xml', FETCH_TIMEOUT_MS);
      const parsed = parseMcpMarketDetailHtml(html);
      if (parsed.githubUrl) repositoryUrl = parsed.githubUrl;
      if (parsed.npmPackage) npmPackage = parsed.npmPackage;
      if (parsed.websiteUrl) websiteUrl = parsed.websiteUrl;
      if (parsed.description && (!description || description === options.name)) {
        description = parsed.description;
      }
      if (parsed.features) features = parsed.features;
      if (parsed.faqMarkdown) faqMarkdown = parsed.faqMarkdown;
    } catch (err) {
      errors.push(describeFetchError(err));
    }
  }

  // 2. 拉取 GitHub README.md 作为完整详情文档
  let markdown: string | undefined;
  const ghRepoMatch = repositoryUrl
    ? /^https?:\/\/github\.com\/([^/\s]+\/[^/\s#?]+)/iu.exec(repositoryUrl.replace(/\.git$/iu, ''))
    : undefined;
  if (ghRepoMatch?.[1]) {
    const repoPath = ghRepoMatch[1].replace(/\/+$/gu, '');
    const candidates = [
      `https://raw.githubusercontent.com/${repoPath}/HEAD/README.md`,
      `https://raw.githubusercontent.com/${repoPath}/main/README.md`,
      `https://raw.githubusercontent.com/${repoPath}/master/README.md`,
    ];
    for (const rawUrl of candidates) {
      try {
        const md = await fetchTextCapped(rawUrl, fetchImpl, 'text/plain', SKILL_MD_FETCH_TIMEOUT_MS);
        if (md.trim()) {
          markdown = md.trim().slice(0, 120_000);
          break;
        }
      } catch (err) {
        const msg = describeFetchError(err);
        if (!msg.includes('HTTP 404')) {
          errors.push(msg);
          break;
        }
      }
    }
  }

  if (!markdown && faqMarkdown) {
    markdown = faqMarkdown;
  }

  let transport: McpTransport = options.transport;
  let command = options.command?.trim();
  let args = options.args ? [...options.args] : undefined;
  let url = options.url?.trim();
  let envKeys = options.envKeys ? [...options.envKeys] : undefined;
  let needsConfig = options.needsConfig;

  // 若列表阶段缺少启动命令/地址，利用详情页发现的 npmPackage 或 README mcpServers 配置自动补齐
  if (!command && !url && npmPackage) {
    transport = 'stdio';
    command = 'npx';
    args = ['-y', npmPackage];
    needsConfig = Boolean(envKeys && envKeys.length > 0);
  }
  if (!command && !url && markdown) {
    const extracted = extractMcpConfigFromReadme(markdown);
    if (extracted.transport) transport = extracted.transport;
    if (extracted.command) {
      command = extracted.command;
      args = extracted.args ? [...extracted.args] : undefined;
      envKeys = extracted.envKeys ? [...extracted.envKeys] : envKeys;
      needsConfig = Boolean(envKeys && envKeys.length > 0);
    } else if (extracted.url) {
      url = extracted.url;
      needsConfig = /\{[^}]+\}/u.test(extracted.url);
    }
  }

  const installCommand =
    command
      ? [command, ...(args ?? [])].join(' ')
      : npmPackage
        ? `npx -y ${npmPackage}`
        : url || undefined;

  const detail: McpMarketDetail = {
    id: options.id,
    name: options.name,
    ...(slug ? { slug } : {}),
    marketUrl,
    ...(repositoryUrl ? { repositoryUrl } : {}),
    ...(websiteUrl ? { websiteUrl } : {}),
    ...(npmPackage ? { npmPackage } : {}),
    ...(options.author ? { author: options.author } : {}),
    ...(options.stars !== undefined ? { stars: options.stars } : {}),
    ...(options.version ? { version: options.version } : {}),
    transport,
    ...(command ? { command } : {}),
    ...(args && args.length > 0 ? { args } : {}),
    ...(envKeys && envKeys.length > 0 ? { envKeys } : {}),
    ...(url ? { url } : {}),
    ...(needsConfig ? { needsConfig: true } : {}),
    description: description || options.name,
    ...(features && features.length > 0 ? { features } : {}),
    ...(markdown ? { markdown } : {}),
    ...(installCommand ? { installCommand } : {}),
    ...(!markdown && errors.length > 0 ? { error: errors[0] } : {}),
  };

  if (markdown || repositoryUrl || npmPackage) {
    mcpDetailCache.set(cacheKey, { expiresAt: now + MCP_DETAIL_CACHE_TTL_MS, detail });
  }
  return detail;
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
    const isOfficial = raw.isOfficial === true ? true : undefined;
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
  const total = typeof payload.total === 'number' && Number.isFinite(payload.total) ? Math.round(payload.total) : undefined;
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

async function fetchRepoSkills(
  source: SkillRepoSource,
  fetchImpl: FetchLike,
): Promise<SkillMarketItem[]> {
  const treeUrl = `https://api.github.com/repos/${source.repo}/git/trees/${encodeURIComponent(source.ref)}?recursive=1`;
  const rawTree = await fetchTextCapped(treeUrl, fetchImpl, 'application/vnd.github+json');
  const treeJson: unknown = JSON.parse(rawTree);
  if (!isRecord(treeJson) || !Array.isArray(treeJson.tree)) return [];

  const skillPaths: { readonly subpath: string; readonly rawPath: string; readonly folderName: string }[] = [];
  for (const node of treeJson.tree) {
    if (!isRecord(node) || node.type !== 'blob' || typeof node.path !== 'string') continue;
    const match = /^(.+)\/SKILL\.md$/iu.exec(node.path);
    if (!match) continue;
    const subpath = match[1]!;
    const folderName = subpath.split('/').pop() ?? subpath;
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
        return {
          id: `${source.idPrefix}:${name}`,
          name,
          repo: source.repo,
          ref: source.ref,
          subpath: entry.subpath,
          skillId: entry.folderName,
          url: buildSkillsShUrl(source.repo, entry.folderName),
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

  // 带关键词（>=2 字符）时直接调用 skills.sh 在线模糊检索
  if (cleanQuery.length >= 2) {
    try {
      const searched = await fetchSkillsShSearch(cleanQuery, 60, fetchImpl);
      const state: SkillMarketState = {
        items: searched,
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

  // 优先实时对接 https://www.skills.sh/ 榜单 API（all-time / trending / hot）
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

  // skills.sh 榜单接口不可用时回退拉取官方 GitHub 技能仓库树 + skills.sh 搜索接口
  const [repoSettled, shSettled] = await Promise.all([
    Promise.allSettled(OFFICIAL_SKILL_REPOS.map((repo) => fetchRepoSkills(repo, fetchImpl))),
    Promise.allSettled([
      fetchSkillsShSearch('skill', 24, fetchImpl),
      fetchSkillsShSearch('react', 16, fetchImpl),
    ]),
  ]);

  const byRepoName = new Map<string, SkillMarketItem>();

  for (const res of repoSettled) {
    if (res.status === 'fulfilled') {
      for (const item of res.value) {
        const key = `${item.repo.toLowerCase()}:${item.name.toLowerCase()}`;
        if (!byRepoName.has(key)) {
          byRepoName.set(key, item);
        }
      }
    } else {
      errors.push(describeFetchError(res.reason));
    }
  }

  for (const res of shSettled) {
    if (res.status === 'fulfilled') {
      for (const item of res.value) {
        const key = `${item.repo.toLowerCase()}:${item.name.toLowerCase()}`;
        const existing = byRepoName.get(key);
        if (existing) {
          if (item.installs !== undefined && existing.installs === undefined) {
            byRepoName.set(key, { ...existing, installs: item.installs });
          }
        } else {
          byRepoName.set(key, item);
        }
      }
    } else {
      errors.push(describeFetchError(res.reason));
    }
  }

  const collected = [...byRepoName.values()];
  if (collected.length === 0) {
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

  const state: SkillMarketState = {
    items: collected,
    source: 'online',
    sort,
    page: 0,
    hasMore: false,
    ...(cleanQuery ? { query: cleanQuery } : {}),
    updatedAt: now,
  };
  skillMarketCache.set(cacheKey, { expiresAt: now + SKILL_MARKET_CACHE_TTL_MS, state });
  return state;
}

function stripSkillFrontmatter(markdown: string, fallbackName: string): {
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
export async function fetchSkillMarketDetail(
  options: FetchSkillMarketDetailOptions,
): Promise<SkillMarketDetail> {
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
