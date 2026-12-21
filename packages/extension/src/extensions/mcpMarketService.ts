/**
 * 在线 MCP 市场服务（对齐 Kettu Marketplace）：
 * - 主数据源：官方 MCP Registry API（https://registry.modelcontextprotocol.io/v0.1），
 *   按 Kettu 精选官方清单拉取各服务器最新版本，搜索直连官方 Registry `/servers?search=...`；
 * - 详情页支持读取 GitHub README 与 mcpmarket.com 页面解析，断网时降级到离线精选目录。
 */
import type {
  McpMarketCategory,
  McpMarketDetail,
  McpMarketItem,
  McpMarketState,
  McpTransport,
} from '@harness-deck/shared';
import { createProxyAwareFetch, describeFetchError, type FetchLike } from '../providers/proxyFetch.ts';
import {
  BUILTIN_MCP_BY_NAME,
  BUILTIN_MCP_MARKET,
  FETCH_TIMEOUT_MS,
  SKILL_MD_FETCH_TIMEOUT_MS,
  fetchTextCapped,
  isRecord,
} from './marketBuiltins.ts';

const MCP_MARKET_ORIGIN = 'https://mcpmarket.com';
export const MCP_REGISTRY_BASE_URL = 'https://registry.modelcontextprotocol.io/v0.1';
const MCP_REGISTRY_ENDPOINTS = [
  `${MCP_REGISTRY_BASE_URL}/servers`,
  'https://registry.modelcontextprotocol.io/v0/servers',
] as const;
const MCP_MARKET_CACHE_TTL_MS = 10 * 60 * 1000;
const MCP_DETAIL_CACHE_TTL_MS = 10 * 60 * 1000;
const REGISTRY_PARALLEL = 10;
const REGISTRY_PAGE_LIMIT = 48;
const REGISTRY_MIN_SEARCH_LEN = 3;
const GENERIC_MCP_SLUGS = new Set(['mcp', 'server', 'mcp-server', 'registry', 'api', 'default', 'app']);

export interface CuratedMcpListing {
  readonly official?: boolean;
  readonly brand?: string;
  readonly title?: string;
  readonly author?: string;
  readonly category?: McpMarketCategory;
  readonly description?: string;
  readonly localUrl?: string;
}

/** 对齐 Kettu `src/agent-host/marketplace/catalog.ts` 并补充官方 MCP 参考与主流云服务（共 43 个精选官方条目）。 */
export const KETTU_MCP_LISTINGS: Readonly<Record<string, CuratedMcpListing>> = {
  'io.github.github/github-mcp-server': { official: true, brand: 'github', title: 'GitHub', author: 'GitHub', category: 'dev' },
  'com.notion/mcp': { official: true, brand: 'notion', title: 'Notion', author: 'Notion', category: 'collab' },
  'app.linear/linear': { official: true, brand: 'linear', title: 'Linear', author: 'Linear', category: 'collab' },
  'com.figma.mcp/mcp': {
    official: true,
    brand: 'figma',
    title: 'Figma',
    author: 'Figma',
    category: 'collab',
    description:
      'Connects to Figma Desktop local MCP server (enable Dev Mode and turn on the desktop MCP server in Figma Desktop).',
    localUrl: 'http://127.0.0.1:3845/mcp',
  },
  'io.github.microsoft/playwright-mcp': {
    official: true,
    brand: 'playwright',
    title: 'Playwright',
    author: 'Microsoft',
    category: 'web',
  },
  'io.github.upstash/context7': { official: true, title: 'Context7', author: 'Upstash', category: 'dev' },
  'io.github.getsentry/sentry-mcp': { official: true, brand: 'sentry', title: 'Sentry', author: 'Sentry', category: 'dev' },
  'com.stripe/mcp': { official: true, brand: 'stripe', title: 'Stripe', author: 'Stripe', category: 'dev' },
  'com.supabase/mcp': { official: true, brand: 'supabase', title: 'Supabase', author: 'Supabase', category: 'data' },
  'com.cloudflare.mcp/mcp': {
    official: true,
    brand: 'cloudflare',
    title: 'Cloudflare Docs',
    author: 'Cloudflare',
    category: 'dev',
  },
  'com.atlassian/atlassian-mcp-server': {
    official: true,
    brand: 'atlassian',
    title: 'Atlassian',
    author: 'Atlassian',
    category: 'collab',
  },
  'com.vercel/vercel-mcp': { official: true, brand: 'vercel', title: 'Vercel', author: 'Vercel', category: 'dev' },
  'io.github.ChromeDevTools/chrome-devtools-mcp': {
    official: true,
    brand: 'chrome',
    title: 'Chrome DevTools',
    author: 'Chrome DevTools',
    category: 'web',
  },
  'com.gitlab/mcp': { official: true, brand: 'gitlab', title: 'GitLab', author: 'GitLab', category: 'dev' },
  'io.github.timescale/pg-aiguide': {
    official: true,
    brand: 'postgresql',
    title: 'Postgres AI Guide',
    author: 'Timescale',
    category: 'data',
  },
  'com.neon/mcp': { official: true, title: 'Neon', author: 'Neon', category: 'data' },
  'io.prisma/mcp': { official: true, brand: 'prisma', title: 'Prisma', author: 'Prisma', category: 'data' },
  'io.github.ClickHouse/mcp-clickhouse': {
    official: true,
    brand: 'clickhouse',
    title: 'ClickHouse',
    author: 'ClickHouse',
    category: 'data',
  },
  'io.github.PostHog/mcp': { official: true, brand: 'posthog', title: 'PostHog', author: 'PostHog', category: 'data' },
  'com.airtable/mcp': { official: true, brand: 'airtable', title: 'Airtable', author: 'Airtable', category: 'collab' },
  'net.todoist/mcp': { official: true, brand: 'todoist', title: 'Todoist', author: 'Todoist', category: 'collab' },
  'com.zapier/mcp': { official: true, title: 'Zapier', author: 'Zapier', category: 'collab' },
  'com.canva.mcp/mcp': { official: true, title: 'Canva', author: 'Canva', category: 'collab' },
  'io.github.miroapp/mcp-server': { official: true, brand: 'miro', title: 'Miro', author: 'Miro', category: 'collab' },
  'com.webflow/mcp': { official: true, brand: 'webflow', title: 'Webflow', author: 'Webflow', category: 'collab' },
  'io.github.modelcontextprotocol/server-filesystem': {
    official: true,
    title: 'Filesystem',
    author: 'Model Context Protocol',
    category: 'dev',
  },
  'io.github.modelcontextprotocol/server-fetch': {
    official: true,
    title: 'Fetch',
    author: 'Model Context Protocol',
    category: 'web',
  },
  'io.github.modelcontextprotocol/server-memory': {
    official: true,
    title: 'Memory',
    author: 'Model Context Protocol',
    category: 'data',
  },
  'io.github.modelcontextprotocol/server-sequential-thinking': {
    official: true,
    title: 'Sequential Thinking',
    author: 'Model Context Protocol',
    category: 'dev',
  },
  'io.github.modelcontextprotocol/server-git': {
    official: true,
    title: 'Git',
    author: 'Model Context Protocol',
    category: 'dev',
  },
  'ai.exa/exa': { official: true, title: 'Exa', author: 'Exa', category: 'web' },
  'co.huggingface/hf-mcp-server': { official: true, title: 'Hugging Face', author: 'Hugging Face', category: 'data' },
  'com.microsoft/azure': { official: true, title: 'Azure', author: 'Microsoft', category: 'dev' },
  'io.github.containers/kubernetes-mcp-server': {
    official: true,
    title: 'Kubernetes',
    author: 'Containers',
    category: 'dev',
  },
  'com.railway/mcp': { official: true, title: 'Railway', author: 'Railway', category: 'dev' },
  'com.planetscale/mcp': { official: true, title: 'PlanetScale', author: 'PlanetScale', category: 'data' },
  'com.paypal.mcp/mcp': { official: true, title: 'PayPal', author: 'PayPal', category: 'dev' },
  'com.amplitude/mcp-server': { official: true, title: 'Amplitude', author: 'Amplitude', category: 'data' },
  'com.resend/mcp': { official: true, title: 'Resend', author: 'Resend', category: 'collab' },
  'com.clerk/mcp': { official: true, title: 'Clerk', author: 'Clerk', category: 'dev' },
  'com.auth0/mcp': { official: true, title: 'Auth0', author: 'Auth0', category: 'dev' },
  'io.sanity.www/mcp': { official: true, title: 'Sanity', author: 'Sanity', category: 'collab' },
  'com.monday/monday.com': { official: true, title: 'monday.com', author: 'monday.com', category: 'collab' },
};

export const KETTU_MCP_CATALOG_IDS: readonly string[] = Object.keys(KETTU_MCP_LISTINGS);

const mcpMarketCache = new Map<string, { readonly expiresAt: number; readonly state: McpMarketState }>();
let mcpMarketCatalogCache:
  | {
      readonly expiresAt: number;
      readonly items: readonly McpMarketItem[];
      readonly curated: readonly McpMarketItem[];
      readonly nextCursor?: string;
    }
  | undefined;
const mcpDetailCache = new Map<string, { readonly expiresAt: number; readonly detail: McpMarketDetail }>();

export function clearMcpMarketCacheForTests(): void {
  mcpMarketCache.clear();
  mcpMarketCatalogCache = undefined;
  mcpDetailCache.clear();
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

function shortMcpSlug(rawName: string): string {
  const trimmed = rawName.trim();
  const slashIdx = trimmed.lastIndexOf('/');
  const base = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  return base.replace(/^@[^/]+\//u, '').trim() || trimmed;
}

/** 当官方 Registry 的 slug 为 `mcp` / `mcp-server` 等泛称且缺少 title 时，从反向域名命名空间派生可读名称。 */
function readableNamespaceLabel(fullName: string): string {
  const ns = fullName.split('/')[0]?.trim() ?? '';
  if (!ns) return fullName;
  const parts = ns.split('.').filter(Boolean);
  if (parts.length >= 3 && parts[0] === 'io' && parts[1] === 'github') {
    return parts.slice(2).join('.');
  }
  if (parts.length >= 2) {
    const clean = parts.filter((part, idx) => !(idx === parts.length - 1 && part.toLowerCase() === 'mcp' && parts.length > 2));
    if (clean.length >= 2) {
      return [...clean].reverse().join('.');
    }
  }
  return ns;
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

/** 解析官方 MCP Registry 单条服务器记录（支持 `/servers/{id}/versions/latest` 与列表项）。 */
export function parseMcpRegistrySingleEntry(
  rawEntry: unknown,
  fallbackRegistryId?: string,
): McpMarketItem | undefined {
  if (!isRecord(rawEntry)) return undefined;
  const server = isRecord(rawEntry.server) ? rawEntry.server : rawEntry;
  const meta = isRecord(rawEntry._meta) ? rawEntry._meta : undefined;
  const officialMeta =
    meta && isRecord(meta['io.modelcontextprotocol.registry/official'])
      ? meta['io.modelcontextprotocol.registry/official']
      : undefined;
  if (officialMeta && officialMeta.isLatest === false) return undefined;
  if (officialMeta && typeof officialMeta.status === 'string' && officialMeta.status !== 'active') return undefined;

  const fullName = (typeof server.name === 'string' ? server.name.trim() : '') || (fallbackRegistryId ?? '');
  if (!fullName) return undefined;
  const curated = Object.hasOwn(KETTU_MCP_LISTINGS, fullName) ? KETTU_MCP_LISTINGS[fullName] : undefined;
  const slug = shortMcpSlug(fullName);
  const genericSlug = GENERIC_MCP_SLUGS.has(slug.toLowerCase());
  const id = curated || genericSlug ? fullName : normalizeMarketId(slug);
  const displayName =
    curated?.title ??
    (typeof server.title === 'string' && server.title.trim() ? server.title.trim() : undefined) ??
    (genericSlug ? readableNamespaceLabel(fullName) : slug);

  const description = curated?.description ?? (typeof server.description === 'string' ? server.description.trim() : '');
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

  // 0. 精选本地覆盖（如 Figma Desktop 本地 MCP 端点）
  if (curated?.localUrl) {
    transport = 'http';
    url = curated.localUrl;
  }

  // 1. 优先检查远程 HTTP / SSE 端点（streamable-http 优先，与 Kettu registry.ts 一致）
  if (!transport && Array.isArray(server.remotes)) {
    const orderedRemotes = [...server.remotes].sort((a, b) => {
      const ta = isRecord(a) && typeof a.type === 'string' ? a.type.toLowerCase() : '';
      const tb = isRecord(b) && typeof b.type === 'string' ? b.type.toLowerCase() : '';
      return (ta === 'streamable-http' ? 0 : 1) - (tb === 'streamable-http' ? 0 : 1);
    });
    for (const remote of orderedRemotes) {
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

  if (!transport) return undefined;

  const builtin =
    BUILTIN_MCP_BY_NAME.get(fullName.toLowerCase()) ??
    BUILTIN_MCP_BY_NAME.get(slug.toLowerCase()) ??
    BUILTIN_MCP_BY_NAME.get(id.toLowerCase());
  const desc = description || builtin?.description || fullName;
  const author = curated?.author ?? builtin?.author ?? readableNamespaceLabel(fullName);

  return {
    id,
    name: displayName,
    transport,
    ...(command ? { command } : {}),
    ...(args && args.length > 0 ? { args } : {}),
    ...(envKeys && envKeys.length > 0 ? { envKeys } : {}),
    ...(url ? { url } : {}),
    ...(needsConfig ? { needsConfig: true } : {}),
    category: curated?.category ?? builtin?.category ?? inferMcpCategory(displayName, desc),
    description: desc,
    ...(builtin?.descZh ? { descZh: builtin.descZh } : {}),
    ...(description ? { descEn: description } : builtin?.descEn ? { descEn: builtin.descEn } : {}),
    ...(version ? { version } : {}),
    ...(repositoryUrl ? { repositoryUrl } : builtin?.repositoryUrl ? { repositoryUrl: builtin.repositoryUrl } : {}),
    ...(author ? { author } : {}),
    ...(curated?.brand ? { brand: curated.brand } : builtin?.brand ? { brand: builtin.brand } : {}),
    ...(curated?.official ? { isOfficial: true } : {}),
  };
}

/** 解析官方 MCP Registry 分页响应（含 `metadata.nextCursor`）。 */
export function parseMcpRegistryPage(payload: unknown): {
  readonly items: McpMarketItem[];
  readonly nextCursor?: string;
} {
  if (!isRecord(payload) || !Array.isArray(payload.servers)) {
    return { items: [] };
  }

  const deduped = new Map<string, McpMarketItem>();
  for (const rawEntry of payload.servers) {
    const parsed = parseMcpRegistrySingleEntry(rawEntry);
    if (!parsed) continue;
    let key = parsed.id;
    if (deduped.has(key)) {
      const server = isRecord(rawEntry) && isRecord(rawEntry.server) ? rawEntry.server : rawEntry;
      const fullName = isRecord(server) && typeof server.name === 'string' ? server.name.trim() : '';
      if (fullName && !deduped.has(fullName)) {
        key = fullName;
        deduped.set(key, { ...parsed, id: fullName });
      }
      continue;
    }
    deduped.set(key, parsed);
  }

  const meta = isRecord(payload.metadata) ? payload.metadata : undefined;
  const rawCursor = typeof meta?.nextCursor === 'string' ? meta.nextCursor.trim() : '';
  return {
    items: [...deduped.values()],
    ...(rawCursor ? { nextCursor: rawCursor } : {}),
  };
}

/** 解析官方 MCP Registry API 返回的 JSON 为统一的 McpMarketItem 列表。 */
export function parseMcpRegistryPayload(payload: unknown): McpMarketItem[] {
  return parseMcpRegistryPage(payload).items;
}

function mapMcpMarketCategory(categorySlug: string | undefined, name: string, description: string): McpMarketCategory {
  const slug = (categorySlug ?? '').toLowerCase();
  if (/(?:^|-)(web-scraping|scraping|browser|search|crawl|network|fetch)(?:-|$)/u.test(slug)) return 'web';
  if (/(?:^|-)(developer|api|devops|deployment|security|testing|code|cli|version-control)(?:-|$)/u.test(slug)) {
    return 'dev';
  }
  if (/(?:^|-)(data|database|databases|analytics|monitoring|finance|ml|ai|memory|storage)(?:-|$)/u.test(slug)) {
    return 'data';
  }
  if (/(?:^|-)(productivity|workflow|content|learning|documentation|communication|design|collab|marketing|social)(?:-|$)/u.test(slug)) {
    return 'collab';
  }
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

function extractBalancedJsonObject(
  text: string,
  openBraceIdx: number,
): { readonly raw: string; readonly endIdx: number } | undefined {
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

/** 对齐 Kettu `catalog.ts`：并发按官方 MCP Registry `/v0.1/servers/{id}/versions/latest` 拉取 25 个精选服务器。 */
async function fetchKettuRegistryCatalog(fetchImpl: FetchLike): Promise<McpMarketItem[]> {
  const results = new Map<string, McpMarketItem>();
  let anySucceeded = false;
  let lastError: unknown;

  for (let i = 0; i < KETTU_MCP_CATALOG_IDS.length; i += REGISTRY_PARALLEL) {
    const batch = KETTU_MCP_CATALOG_IDS.slice(i, i + REGISTRY_PARALLEL);
    await Promise.all(
      batch.map(async (registryId) => {
        const url = `${MCP_REGISTRY_BASE_URL}/servers/${encodeURIComponent(registryId)}/versions/latest`;
        try {
          const raw = await fetchTextCapped(url, fetchImpl, 'application/json');
          const parsed = parseMcpRegistrySingleEntry(JSON.parse(raw), registryId);
          if (parsed) {
            results.set(registryId, parsed);
            anySucceeded = true;
          }
        } catch (err) {
          lastError = err;
        }
      }),
    );
  }

  if (!anySucceeded) {
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'MCP registry catalog unavailable'));
  }

  // 严格保持 Kettu 精选展示顺序，个别条目在 Registry 暂时缺席时用离线内置定义补齐
  const ordered: McpMarketItem[] = [];
  for (const id of KETTU_MCP_CATALOG_IDS) {
    const live = results.get(id);
    if (live) {
      ordered.push(live);
    } else {
      const builtin = BUILTIN_MCP_MARKET.find((b) => b.id === id);
      if (builtin) ordered.push(builtin);
    }
  }
  return ordered;
}

async function fetchMcpRegistryPage(
  query: string,
  cursor: string | undefined,
  fetchImpl: FetchLike,
  limit = REGISTRY_PAGE_LIMIT,
): Promise<{ readonly items: McpMarketItem[]; readonly nextCursor?: string }> {
  let lastError: unknown;
  for (const endpoint of MCP_REGISTRY_ENDPOINTS) {
    const url = new URL(endpoint);
    url.searchParams.set('version', 'latest');
    url.searchParams.set('limit', String(limit));
    if (query) {
      url.searchParams.set('search', query);
    }
    if (cursor) {
      url.searchParams.set('cursor', cursor);
    }
    try {
      const raw = await fetchTextCapped(url.toString(), fetchImpl, 'application/json');
      return parseMcpRegistryPage(JSON.parse(raw));
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'MCP registry unavailable'));
}

function matchesMcpNameOrId(entry: McpMarketItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    entry.name.toLowerCase().includes(q) ||
    entry.id.toLowerCase().includes(q) ||
    (entry.author?.toLowerCase().includes(q) ?? false)
  );
}

export async function fetchOnlineMcpMarket(options?: {
  readonly query?: string;
  readonly cursor?: string;
  readonly force?: boolean;
  readonly fetchImpl?: FetchLike;
  readonly getHttpProxy?: () => string | undefined;
}): Promise<McpMarketState> {
  const cleanQuery = options?.query?.trim() ?? '';
  const cleanCursor = options?.cursor?.trim() ?? '';
  const cacheKey = `${cleanQuery.toLowerCase()}::${cleanCursor}`;
  const now = Date.now();
  if (!options?.force) {
    const cached = mcpMarketCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.state;
    }
  }

  const fetchImpl: FetchLike = options?.fetchImpl ?? createProxyAwareFetch(options?.getHttpProxy);

  try {
    let items: McpMarketItem[] = [];
    let nextCursor: string | undefined;

    if (cleanCursor) {
      // 分页加载官方 MCP Registry 下一页（社区/注册表目录与搜索均支持 cursor 翻页）
      const page = await fetchMcpRegistryPage(
        cleanQuery.length >= REGISTRY_MIN_SEARCH_LEN ? cleanQuery : '',
        cleanCursor,
        fetchImpl,
      );
      items = page.items;
      nextCursor = page.nextCursor;
    } else if (cleanQuery) {
      const curatedSource = mcpMarketCatalogCache?.curated ?? BUILTIN_MCP_MARKET;
      const curatedAllMatches = filterMcpItemsByQuery(curatedSource, cleanQuery);
      const curatedPrimary = curatedAllMatches.filter((item) => matchesMcpNameOrId(item, cleanQuery));
      const curatedSecondary = curatedAllMatches.filter((item) => !matchesMcpNameOrId(item, cleanQuery));

      const seen = new Set<string>();
      const pushUnique = (list: readonly McpMarketItem[]) => {
        for (const item of list) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          items.push(item);
        }
      };

      if (cleanQuery.length >= REGISTRY_MIN_SEARCH_LEN) {
        // 对齐 Kettu：官方精选名称命中置顶，随后衔接官方 MCP Registry 全量在线检索（支持分页加载更多）
        const searched = await fetchMcpRegistryPage(cleanQuery, undefined, fetchImpl);
        pushUnique(curatedPrimary);
        pushUnique(searched.items);
        pushUnique(curatedSecondary);
        nextCursor = searched.nextCursor;
      } else {
        // 官方 Registry `/v0.1/servers?search=` 要求至少 3 个字符，短关键词在精选与已缓存目录内即时过滤避免 422
        const pool = mcpMarketCatalogCache?.items ?? BUILTIN_MCP_MARKET;
        pushUnique(curatedPrimary);
        pushUnique(filterMcpItemsByQuery(pool, cleanQuery));
        pushUnique(curatedSecondary);
      }
    } else if (!options?.force && mcpMarketCatalogCache && mcpMarketCatalogCache.expiresAt > now) {
      items = [...mcpMarketCatalogCache.items];
      nextCursor = mcpMarketCatalogCache.nextCursor;
    } else {
      // 对齐 Kettu 架构：并发拉取官方精选清单 + 官方 MCP Registry 社区目录首页（支持游标分页无限浏览）
      const [curatedRes, registryRes] = await Promise.allSettled([
        fetchKettuRegistryCatalog(fetchImpl),
        fetchMcpRegistryPage('', undefined, fetchImpl),
      ]);

      if (curatedRes.status === 'rejected' && registryRes.status === 'rejected') {
        throw curatedRes.reason ?? registryRes.reason;
      }

      const curatedItems = curatedRes.status === 'fulfilled' ? curatedRes.value : BUILTIN_MCP_MARKET;
      const registryPage = registryRes.status === 'fulfilled' ? registryRes.value : { items: [] };
      nextCursor = registryPage.nextCursor;

      const seen = new Set<string>();
      for (const item of curatedItems) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
      for (const item of registryPage.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }

      mcpMarketCatalogCache = {
        expiresAt: now + MCP_MARKET_CACHE_TTL_MS,
        items,
        curated: curatedItems,
        ...(nextCursor ? { nextCursor } : {}),
      };
    }

    const state: McpMarketState = {
      items,
      source: 'online',
      ...(cleanQuery ? { query: cleanQuery } : {}),
      ...(!cleanQuery && !cleanCursor ? { total: items.length } : {}),
      ...(nextCursor ? { nextCursor, hasMore: true } : { hasMore: false }),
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
      hasMore: false,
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
          const answer =
            isRecord(q.acceptedAnswer) && typeof q.acceptedAnswer.text === 'string'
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
    const cleaned = rawBlock.replace(/^\s*\/\/.*$/gmu, '').replace(/,\s*([}\]])/gu, '$1');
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
  readonly brand?: string;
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
export async function fetchMcpMarketDetail(options: FetchMcpMarketDetailOptions): Promise<McpMarketDetail> {
  const slug = options.slug?.trim();
  const explicitMarketUrl = options.marketUrl?.trim() || '';
  const marketUrl =
    explicitMarketUrl ||
    (slug
      ? `${MCP_MARKET_ORIGIN}/zh/server/${encodeURIComponent(slug)}`
      : options.repositoryUrl?.trim() || `${MCP_REGISTRY_BASE_URL}/servers/${encodeURIComponent(options.id)}/versions/latest`);
  const cacheKey = `${(slug || options.id).toLowerCase()}:${marketUrl.toLowerCase()}`;
  const now = Date.now();
  if (!options.force) {
    const cached = mcpDetailCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return {
        ...cached.detail,
        id: options.id,
        ...(options.brand ? { brand: options.brand } : {}),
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

  // 1. 仅当指向具体的 mcpmarket.com 服务器详情页时才抓取页面（避免对官方 Registry 条目误抓 mcpmarket 首页）
  const isMcpMarketServerPage = Boolean(slug) || /^https:\/\/mcpmarket\.com\/(?:[^/]+\/)?server\//iu.test(marketUrl);
  if (isMcpMarketServerPage) {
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

  const installCommand = command ? [command, ...(args ?? [])].join(' ') : npmPackage ? `npx -y ${npmPackage}` : url || undefined;

  const detail: McpMarketDetail = {
    id: options.id,
    name: options.name,
    ...(slug ? { slug } : {}),
    marketUrl,
    ...(repositoryUrl ? { repositoryUrl } : {}),
    ...(websiteUrl ? { websiteUrl } : {}),
    ...(npmPackage ? { npmPackage } : {}),
    ...(options.author ? { author: options.author } : {}),
    ...(options.brand ? { brand: options.brand } : {}),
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
