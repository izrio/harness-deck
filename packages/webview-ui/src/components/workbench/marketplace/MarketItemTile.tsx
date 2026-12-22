/**
 * 市场统一图标块（对齐 Kettu `ItemTile` + `tile-art.ts`）：
 * - MCP 服务器：优先品牌 SVG 标志（GitHub / Notion / Linear / Figma / Playwright / Supabase 等）→
 *   内置知名服务器专属图标（Context7 / Neon / Zapier / Canva / Filesystem / Memory / Fetch 等）→
 *   按关键词/分类匹配离线 Iconify 图标 + 名称哈希色块；
 * - 技能：优先 Kettu 官方技能专属图标（pdf / docx / xlsx / pptx / frontend-design / mcp-builder / webapp-testing 等）→
 *   官方仓库品牌标志（Cloudflare / Supabase / Prisma / Vercel）→
 *   按关键词/分类匹配离线 Iconify 图标 + 名称哈希色块。
 */
import type { CSSProperties, ReactNode } from 'react';
import { Icon as OfflineIcon } from '@iconify/react/offline';
import { cn } from '../../../lib/utils.ts';
import { HaloCircleLogo } from '../../HaloCircleLogo.tsx';
import {
  BeakerIcon,
  BookIcon,
  BrainIcon,
  BugIcon,
  CloudIcon,
  CodeIcon,
  DatabaseIcon,
  FolderIcon,
  GitBranchIcon,
  GlobeIcon,
  ImageIcon,
  LayersIcon,
  LogIcon,
  MailIcon,
  PaletteIcon,
  PlugIcon,
  PresentationIcon,
  PuzzleIcon,
  SearchIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TableIcon,
  TerminalIcon,
  ToolIcon,
  ZapIcon,
} from '../../icons.tsx';
import { brandMarkById, resolveMcpBrandMark, type MarketBrandMark } from './marketBrandMarks.ts';
import './market-tiles.css';

type GlyphId =
  | 'beaker'
  | 'book'
  | 'brain'
  | 'bug'
  | 'cloud'
  | 'code'
  | 'database'
  | 'folder'
  | 'git'
  | 'globe'
  | 'image'
  | 'layers'
  | 'doc'
  | 'mail'
  | 'palette'
  | 'plug'
  | 'presentation'
  | 'puzzle'
  | 'search'
  | 'shield'
  | 'sparkles'
  | 'table'
  | 'terminal'
  | 'tool'
  | 'zap';

function renderGlyph(id: GlyphId, className: string): ReactNode {
  switch (id) {
    case 'beaker':
      return <BeakerIcon className={className} />;
    case 'book':
      return <BookIcon className={className} />;
    case 'brain':
      return <BrainIcon className={className} />;
    case 'bug':
      return <BugIcon className={className} />;
    case 'cloud':
      return <CloudIcon className={className} />;
    case 'code':
      return <CodeIcon className={className} />;
    case 'database':
      return <DatabaseIcon className={className} />;
    case 'folder':
      return <FolderIcon className={className} />;
    case 'git':
      return <GitBranchIcon className={className} />;
    case 'globe':
      return <GlobeIcon className={className} />;
    case 'image':
      return <ImageIcon className={className} />;
    case 'layers':
      return <LayersIcon className={className} />;
    case 'doc':
      return <LogIcon className={className} />;
    case 'mail':
      return <MailIcon className={className} />;
    case 'palette':
      return <PaletteIcon className={className} />;
    case 'plug':
      return <PlugIcon className={className} />;
    case 'presentation':
      return <PresentationIcon className={className} />;
    case 'puzzle':
      return <PuzzleIcon className={className} />;
    case 'search':
      return <SearchIcon className={className} />;
    case 'shield':
      return <ShieldCheckIcon className={className} />;
    case 'sparkles':
      return <SparklesIcon className={className} />;
    case 'table':
      return <TableIcon className={className} />;
    case 'terminal':
      return <TerminalIcon className={className} />;
    case 'tool':
      return <ToolIcon className={className} />;
    case 'zap':
      return <ZapIcon className={className} />;
  }
}

interface TileGlyph {
  readonly glyph: GlyphId;
  readonly color: string;
}

/** 对齐 Kettu `SKILLS` 专属技能图标与底色映射。 */
const KNOWN_SKILL_GLYPHS: Readonly<Record<string, TileGlyph>> = {
  pdf: { glyph: 'doc', color: 'var(--mkt-tile-pdf)' },
  docx: { glyph: 'doc', color: 'var(--mkt-tile-word)' },
  xlsx: { glyph: 'table', color: 'var(--mkt-tile-excel)' },
  pptx: { glyph: 'presentation', color: 'var(--mkt-tile-powerpoint)' },
  'webapp-testing': { glyph: 'beaker', color: 'var(--mkt-tile-teal)' },
  'mcp-builder': { glyph: 'plug', color: 'var(--mkt-tile-violet)' },
  'skill-creator': { glyph: 'sparkles', color: 'var(--mkt-tile-violet)' },
  'frontend-design': { glyph: 'palette', color: 'var(--mkt-tile-cyan)' },
  'canvas-design': { glyph: 'palette', color: 'var(--mkt-tile-pink)' },
  'algorithmic-art': { glyph: 'sparkles', color: 'var(--mkt-tile-pink)' },
  'theme-factory': { glyph: 'palette', color: 'var(--mkt-tile-pink)' },
  'brand-guidelines': { glyph: 'book', color: 'var(--mkt-tile-amber)' },
  'slack-gif-creator': { glyph: 'image', color: 'var(--mkt-tile-amber)' },
  'internal-comms': { glyph: 'mail', color: 'var(--mkt-tile-sky)' },
  'web-artifacts-builder': { glyph: 'globe', color: 'var(--mkt-tile-sky)' },
  'doc-coauthoring': { glyph: 'doc', color: 'var(--mkt-tile-slate)' },
};

/** 对齐 Kettu `SERVERS` 无品牌标志的知名 MCP 服务器专属图标。 */
const KNOWN_MCP_GLYPHS: Readonly<Record<string, TileGlyph>> = {
  'io.github.upstash/context7': { glyph: 'book', color: 'var(--mkt-tile-emerald)' },
  context7: { glyph: 'book', color: 'var(--mkt-tile-emerald)' },
  'com.neon/mcp': { glyph: 'database', color: 'var(--mkt-tile-emerald)' },
  neon: { glyph: 'database', color: 'var(--mkt-tile-emerald)' },
  'com.zapier/mcp': { glyph: 'zap', color: 'var(--mkt-brand-zapier)' },
  zapier: { glyph: 'zap', color: 'var(--mkt-brand-zapier)' },
  'com.canva.mcp/mcp': { glyph: 'palette', color: 'var(--mkt-brand-canva)' },
  canva: { glyph: 'palette', color: 'var(--mkt-brand-canva)' },
  filesystem: { glyph: 'folder', color: 'var(--mkt-tile-sky)' },
  git: { glyph: 'git', color: 'var(--mkt-tile-powerpoint)' },
  memory: { glyph: 'brain', color: 'var(--mkt-tile-violet)' },
  'sequential-thinking': { glyph: 'brain', color: 'var(--mkt-tile-violet)' },
  fetch: { glyph: 'globe', color: 'var(--mkt-tile-teal)' },
  'brave-search': { glyph: 'search', color: 'var(--mkt-tile-amber)' },
  sqlite: { glyph: 'database', color: 'var(--mkt-tile-sky)' },
  puppeteer: { glyph: 'terminal', color: 'var(--mkt-tile-cyan)' },
};

const HASH_TILE_COLORS: readonly string[] = [
  'var(--mkt-tile-violet)',
  'var(--mkt-tile-sky)',
  'var(--mkt-tile-teal)',
  'var(--mkt-tile-emerald)',
  'var(--mkt-tile-pink)',
  'var(--mkt-tile-cyan)',
  'var(--mkt-tile-amber)',
  'var(--mkt-tile-slate)',
];

function hashTileColor(seed: string): string {
  let hash = 0;
  for (const ch of seed.toLowerCase()) {
    hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  }
  return HASH_TILE_COLORS[hash % HASH_TILE_COLORS.length]!;
}

const KEYWORD_GLYPHS: readonly (readonly [RegExp, GlyphId])[] = [
  [/secur|audit|vuln|crypto|pentest|auth/u, 'shield'],
  [/test|spec|qa|e2e|assert|jest|vitest|cypress/u, 'beaker'],
  [/sql|postgres|mysql|sqlite|mongo|redis|db|database|prisma|supabase|clickhouse|data/u, 'database'],
  [/cloud|worker|wrangler|deploy|docker|k8s|aws|gcp|azure|vercel|infra/u, 'cloud'],
  [/design|canvas|theme|style|color|css|tailwind|ui|ux|figma|art|animat|motion/u, 'palette'],
  [/react|next|vue|svelte|expo|mobile|frontend|component|layout/u, 'layers'],
  [/pdf|doc|docx|word|markdown|write|book|guide|wiki|note/u, 'book'],
  [/xlsx|excel|csv|sheet|table/u, 'table'],
  [/ppt|slide|deck|present/u, 'presentation'],
  [/git|pr|branch|commit|review|diff/u, 'git'],
  [/search|crawl|scrape|fetch|web|http|browser|url/u, 'globe'],
  [/debug|bug|error|trace|sentry|log|fix/u, 'bug'],
  [/perf|fast|auto|workflow|zap|cron|trigger/u, 'zap'],
  [/brain|think|memory|plan|reason|agent|ai/u, 'brain'],
  [/image|gif|photo|media|svg/u, 'image'],
  [/mail|email|comms|slack|chat|message/u, 'mail'],
  [/file|folder|fs|dir|path/u, 'folder'],
  [/shell|cli|bash|terminal|cmd/u, 'terminal'],
  [/refactor|clean|lint|format|simplify|tool/u, 'tool'],
  [/code|dev|sdk|api|server|ts|typescript|python|rust|go/u, 'code'],
];

function inferGlyphIdByText(text: string, fallback: GlyphId): GlyphId {
  const lower = text.toLowerCase();
  for (const [pattern, glyph] of KEYWORD_GLYPHS) {
    if (pattern.test(lower)) return glyph;
  }
  return fallback;
}

function repoBrandMark(repo: string | undefined): MarketBrandMark | null {
  if (!repo) return null;
  const clean = repo.replace(/^https?:\/\/github\.com\//iu, '').replace(/\.git$/iu, '').toLowerCase();
  const owner = clean.split('/')[0] ?? '';
  if (owner === 'cloudflare' || owner === 'supabase' || owner === 'prisma' || owner === 'vercel-labs' || owner === 'vercel') {
    return brandMarkById(owner);
  }
  return null;
}

export interface MarketItemTileProps {
  readonly kind: 'skill' | 'mcp' | 'plugin';
  readonly id?: string;
  readonly name: string;
  readonly brand?: string;
  readonly repo?: string;
  readonly url?: string;
  readonly description?: string;
  readonly size?: 'sm' | 'md' | 'lg';
  readonly className?: string;
}

const SIZE_CLASSES: Readonly<Record<'sm' | 'md' | 'lg', { box: string; iconPx: number; iconClass: string }>> = {
  sm: { box: 'size-8 rounded-lg', iconPx: 16, iconClass: 'size-4' },
  md: { box: 'size-10 rounded-[11px]', iconPx: 20, iconClass: 'size-5' },
  lg: { box: 'size-12 rounded-2xl', iconPx: 24, iconClass: 'size-6' },
};

function renderBrandTile(
  mark: MarketBrandMark,
  sizing: { box: string; iconPx: number },
  className?: string,
): ReactNode {
  const filled = Boolean(mark.tile);
  const style = {
    ...(filled && mark.tile ? { background: mark.tile } : {}),
    ...(mark.color ? { color: mark.color } : {}),
    '--mkt-icon-px': `${sizing.iconPx}px`,
    '--mkt-mark-scale': mark.scale ?? 1,
  } as CSSProperties;
  return (
    <span
      aria-hidden="true"
      data-testid="market-item-tile"
      data-tile-kind="brand"
      data-filled={filled ? 'true' : undefined}
      data-light-surface={mark.lightSurface ? 'true' : undefined}
      style={style}
      className={cn('mkt-tile', sizing.box, className)}
    >
      <OfflineIcon icon={mark.icon} className="mkt-tile__svg" aria-hidden="true" />
    </span>
  );
}

export function MarketItemTile({
  kind,
  id,
  name,
  brand,
  repo,
  url,
  description,
  size = 'md',
  className,
}: MarketItemTileProps) {
  const sizing = SIZE_CLASSES[size];

  if (kind === 'plugin') {
    if (id === 'halo.circle') {
      return (
        <span
          aria-hidden="true"
          data-testid="market-item-tile"
          data-tile-kind="plugin-brand"
          className={cn('inline-flex shrink-0 items-center justify-center', sizing.box, className)}
        >
          <HaloCircleLogo className="size-full" />
        </span>
      );
    }
    const glyphId = inferGlyphIdByText(`${name} ${id ?? ''} ${description ?? ''}`, 'puzzle');
    const bg = hashTileColor(name || id || 'plugin');
    return (
      <span
        aria-hidden="true"
        data-testid="market-item-tile"
        data-tile-kind="plugin-glyph"
        data-filled="true"
        style={{ background: bg, color: 'var(--mkt-tile-ink)' }}
        className={cn('mkt-tile', sizing.box, className)}
      >
        {renderGlyph(glyphId, sizing.iconClass)}
      </span>
    );
  }

  if (kind === 'mcp') {
    const mark = resolveMcpBrandMark({ brand, name, id, url });
    if (mark) return renderBrandTile(mark, sizing, className);

    const known =
      (id ? KNOWN_MCP_GLYPHS[id.toLowerCase()] : undefined) ??
      KNOWN_MCP_GLYPHS[name.trim().toLowerCase()];
    const glyphId = known?.glyph ?? inferGlyphIdByText(`${name} ${id ?? ''} ${description ?? ''}`, 'plug');
    const bg = known?.color ?? hashTileColor(name || id || 'mcp');
    return (
      <span
        aria-hidden="true"
        data-testid="market-item-tile"
        data-tile-kind="glyph"
        data-filled="true"
        style={{ background: bg, color: 'var(--mkt-tile-ink)' }}
        className={cn('mkt-tile', sizing.box, className)}
      >
        {renderGlyph(glyphId, sizing.iconClass)}
      </span>
    );
  }

  // Skill tile: 1) Kettu 已知技能专属图标 -> 2) 官方品牌仓库图标 -> 3) 语义关键词图标 + 稳定哈希色
  const knownSkill = KNOWN_SKILL_GLYPHS[name.trim().toLowerCase()];
  if (knownSkill) {
    return (
      <span
        aria-hidden="true"
        data-testid="market-item-tile"
        data-tile-kind="skill-known"
        data-filled="true"
        style={{ background: knownSkill.color, color: 'var(--mkt-tile-ink)' }}
        className={cn('mkt-tile', sizing.box, className)}
      >
        {renderGlyph(knownSkill.glyph, sizing.iconClass)}
      </span>
    );
  }

  const repoMark = repoBrandMark(repo);
  if (repoMark) return renderBrandTile(repoMark, sizing, className);

  const glyphId = inferGlyphIdByText(`${name} ${repo ?? ''} ${description ?? ''}`, 'puzzle');
  const bg = hashTileColor(name || repo || 'skill');
  return (
    <span
      aria-hidden="true"
      data-testid="market-item-tile"
      data-tile-kind="glyph"
      data-filled="true"
      style={{ background: bg, color: 'var(--mkt-tile-ink)' }}
      className={cn('mkt-tile', sizing.box, className)}
    >
      {renderGlyph(glyphId, sizing.iconClass)}
    </span>
  );
}
