/**
 * 市场 · 发现空间（对齐 Kettu DiscoverBody）：
 * - 顶部类型筛选胶囊（全部 / 技能 / MCP 服务器），搜索时附带实时命中计数；
 * - 「全部」且未搜索时按主题分区展示（精选 / 热门技能 / MCP 服务器），每区 3 列网格 + 查看全部；
 * - 进入单类型（技能 / MCP）时展示对应排序与细分分类，支持在线目录刷新与分页加载更多。
 */
import type {
  HaloPluginSource,
  InstalledPluginView,
  McpMarketState,
  SkillMarketSort,
  SkillMarketState,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { useT, type MessageKey } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import {
  ChevronRightIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  SpinnerIcon,
} from '../../icons.tsx';
import type { McpMarketCategory, McpMarketEntry } from '../../settings/mcp/mcpCatalog.ts';
import type { SkillMarketCategory, SkillMarketEntry } from '../../settings/skillCatalog.ts';
import { formatCompactCount, MarketCard } from './MarketCard.tsx';

export type DiscoverKind = 'all' | 'plugins' | 'skills' | 'mcp';

const SKILL_SORTS: readonly { readonly id: SkillMarketSort; readonly labelKey: MessageKey }[] = [
  { id: 'all-time', labelKey: 'settings.skills.market.sortAllTime' },
  { id: 'trending', labelKey: 'settings.skills.market.sortTrending' },
  { id: 'hot', labelKey: 'settings.skills.market.sortHot' },
];

const SKILL_CATEGORIES: readonly { readonly id: 'all' | SkillMarketCategory; readonly labelKey: MessageKey }[] = [
  { id: 'all', labelKey: 'settings.skills.market.catAll' },
  { id: 'frontend', labelKey: 'settings.skills.market.catFrontend' },
  { id: 'dev', labelKey: 'settings.skills.market.catDev' },
  { id: 'docs', labelKey: 'settings.skills.market.catDocs' },
  { id: 'design', labelKey: 'settings.skills.market.catDesign' },
];

const MCP_CATEGORIES: readonly { readonly id: 'all' | McpMarketCategory; readonly labelKey: MessageKey }[] = [
  { id: 'all', labelKey: 'settings.mcp.market.catAll' },
  { id: 'dev', labelKey: 'settings.mcp.market.catDev' },
  { id: 'web', labelKey: 'settings.mcp.market.catWeb' },
  { id: 'data', labelKey: 'settings.mcp.market.catData' },
  { id: 'collab', labelKey: 'settings.mcp.market.catCollab' },
];

function skillPublisherOf(repo: string): string {
  const clean = repo.replace(/^https?:\/\/github\.com\//iu, '').replace(/\.git$/iu, '');
  const parts = clean.split('/').filter(Boolean);
  return parts[0] ?? clean;
}

function mcpPublisherOf(entry: McpMarketEntry): string {
  if (entry.author?.trim()) return entry.author.trim();
  if (entry.repositoryUrl) {
    const clean = entry.repositoryUrl.replace(/^https?:\/\/github\.com\//iu, '').replace(/\.git$/iu, '');
    const parts = clean.split('/').filter(Boolean);
    if (parts[0]) return parts[0];
  }
  if (entry.id.includes('/')) {
    return entry.id.split('/')[0]!;
  }
  return entry.transport.toUpperCase();
}

export interface DiscoverViewProps {
  readonly locale: 'zh' | 'en';
  readonly kind: DiscoverKind;
  readonly query: string;
  readonly skillMarket: SkillMarketState | undefined;
  readonly mcpMarket: McpMarketState | undefined;
  readonly skillSort: SkillMarketSort;
  readonly skillCategory: 'all' | SkillMarketCategory;
  readonly mcpCategory: 'all' | McpMarketCategory;
  readonly plugins: readonly InstalledPluginView[];
  readonly skills: readonly SkillMarketEntry[];
  readonly mcpServers: readonly McpMarketEntry[];
  readonly installedSkillNames: ReadonlySet<string>;
  readonly installedMcpKeys: ReadonlySet<string>;
  readonly installingSkill: boolean;
  readonly installingSkillId: string | undefined;
  readonly onKindChange: (kind: DiscoverKind) => void;
  readonly onSkillSortChange: (sort: SkillMarketSort) => void;
  readonly onSkillCategoryChange: (cat: 'all' | SkillMarketCategory) => void;
  readonly onMcpCategoryChange: (cat: 'all' | McpMarketCategory) => void;
  readonly onRefreshSkills: () => void;
  readonly onRefreshMcp: () => void;
  readonly onLoadMoreSkills: () => void;
  readonly onLoadMoreMcp: () => void;
  readonly onOpenSkillDetail: (entry: SkillMarketEntry) => void;
  readonly onInstallSkill: (entry: SkillMarketEntry) => void;
  readonly onOpenMcpDetail: (entry: McpMarketEntry) => void;
  readonly onInstallMcp: (entry: McpMarketEntry) => void;
  readonly onOpenPluginDetail: (plugin: InstalledPluginView) => void;
  readonly onTogglePlugin: (plugin: InstalledPluginView, enabled: boolean) => void;
  readonly onOpenInstallPlugin?: () => void;
  readonly onRefreshPlugins?: () => void;
  readonly onClearSearch: () => void;
  readonly onOpenAddMcp: () => void;
  readonly onOpenAddSkill: () => void;
}

export function DiscoverView(props: DiscoverViewProps) {
  const {
    locale,
    kind,
    query,
    skillMarket,
    mcpMarket,
    skillSort,
    skillCategory,
    mcpCategory,
    plugins,
    skills,
    mcpServers,
    installedSkillNames,
    installedMcpKeys,
    installingSkill,
    installingSkillId,
    onKindChange,
    onSkillSortChange,
    onSkillCategoryChange,
    onMcpCategoryChange,
    onRefreshSkills,
    onRefreshMcp,
    onLoadMoreSkills,
    onLoadMoreMcp,
    onOpenSkillDetail,
    onInstallSkill,
    onOpenMcpDetail,
    onInstallMcp,
    onOpenPluginDetail,
    onTogglePlugin,
    onOpenInstallPlugin,
    onRefreshPlugins,
    onClearSearch,
    onOpenAddMcp,
    onOpenAddSkill,
  } = props;
  const t = useT();
  const isSearching = query.trim().length > 0;
  const totalSearchCount = plugins.length + skills.length + mcpServers.length;

  const resolvePluginSource = (plugin: InstalledPluginView): HaloPluginSource =>
    plugin.source ?? (plugin.official ? 'official' : 'local');

  const pluginSourceLabel = (source: HaloPluginSource) => {
    switch (source) {
      case 'official':
        return t('wb.market.pluginSourceOfficial');
      case 'workspace':
        return t('wb.market.pluginSourceWorkspace');
      case 'local':
      default:
        return t('wb.market.pluginSourceLocal');
    }
  };

  const renderPluginCard = (plugin: InstalledPluginView, showKindLabel: boolean) => {
    const title = (locale === 'zh' ? plugin.nameZh : plugin.nameEn) || plugin.name;
    const desc =
      (locale === 'zh' ? plugin.taglineZh : plugin.taglineEn) ||
      (locale === 'zh' ? plugin.descriptionZh : plugin.descriptionEn);
    const source = resolvePluginSource(plugin);
    return (
      <MarketCard
        key={`plugin:${plugin.id}`}
        kind="plugin"
        itemId={plugin.id}
        name={title}
        publisher={pluginSourceLabel(source)}
        kindLabel={showKindLabel ? t('wb.market.kindPluginShort') : null}
        verified={plugin.official}
        statText={plugin.error ? t('wb.market.pluginErrorBadge') : `v${plugin.version}`}
        description={plugin.error || desc}
        installed={plugin.enabled}
        installedLabel={t('wb.market.pluginEnabled')}
        actionLabel={t('wb.market.pluginEnable')}
        testId={`plugin-market-card-${plugin.id}`}
        actionTestId={`plugin-market-action-${plugin.id}`}
        onOpen={() => onOpenPluginDetail(plugin)}
        onAction={() => onTogglePlugin(plugin, !plugin.enabled)}
      />
    );
  };

  const skillDesc = (entry: SkillMarketEntry) =>
    locale === 'zh'
      ? entry.descZh || entry.description || entry.descEn
      : entry.descEn || entry.description || entry.descZh;

  const mcpDesc = (entry: McpMarketEntry) =>
    locale === 'zh'
      ? entry.descZh || entry.description || entry.descEn
      : entry.descEn || entry.description || entry.descZh;

  const isMcpInstalled = (entry: McpMarketEntry) =>
    installedMcpKeys.has(entry.id.toLowerCase()) || installedMcpKeys.has(entry.name.toLowerCase());

  const renderSkillCard = (entry: SkillMarketEntry, showKindLabel: boolean) => {
    const installed = installedSkillNames.has(entry.name.toLowerCase());
    return (
      <MarketCard
        key={`skill:${entry.id}`}
        kind="skill"
        itemId={entry.id}
        name={entry.name}
        repo={entry.repo}
        publisher={entry.publisher ?? skillPublisherOf(entry.repo)}
        kindLabel={showKindLabel ? t('wb.market.kindSkillShort') : null}
        verified={entry.isOfficial === true}
        statText={entry.installs && entry.installs > 0 ? formatCompactCount(entry.installs) : null}
        description={skillDesc(entry)}
        installed={installed}
        installing={installingSkill && installingSkillId === entry.id}
        disabled={installingSkill}
        testId={`skill-market-card-${entry.id}`}
        actionTestId={`skill-market-install-${entry.id}`}
        onOpen={() => onOpenSkillDetail(entry)}
        onAction={() => onInstallSkill(entry)}
      />
    );
  };

  const renderMcpCard = (entry: McpMarketEntry, showKindLabel: boolean) => {
    const installed = isMcpInstalled(entry);
    return (
      <MarketCard
        key={`mcp:${entry.id}`}
        kind="mcp"
        itemId={entry.id}
        name={entry.name}
        {...(entry.brand ? { brand: entry.brand } : {})}
        {...(entry.url ? { url: entry.url } : {})}
        publisher={mcpPublisherOf(entry)}
        kindLabel={showKindLabel ? t('wb.market.kindMcpShort') : null}
        verified={
          entry.isOfficial === true ||
          entry.author?.toLowerCase() === 'modelcontextprotocol' ||
          entry.author?.toLowerCase() === 'anthropic'
        }
        statText={entry.stars && entry.stars > 0 ? `★ ${formatCompactCount(entry.stars)}` : null}
        description={mcpDesc(entry)}
        installed={installed}
        needsConfig={entry.needsConfig === true}
        testId={`mcp-market-card-${entry.id}`}
        actionTestId={`mcp-market-install-${entry.id}`}
        onOpen={() => onOpenMcpDetail(entry)}
        onAction={() => onInstallMcp(entry)}
      />
    );
  };

  const kindChips: readonly { readonly id: DiscoverKind; readonly label: string; readonly count: number | null }[] = [
    { id: 'all', label: t('wb.market.kindAll'), count: isSearching ? totalSearchCount : null },
    { id: 'plugins', label: t('wb.market.kindPlugins'), count: isSearching ? plugins.length : plugins.length > 0 ? plugins.length : null },
    { id: 'skills', label: t('wb.market.kindSkills'), count: isSearching ? skills.length : null },
    { id: 'mcp', label: t('wb.market.kindMcp'), count: isSearching ? mcpServers.length : null },
  ];

  const featuredItems = (() => {
    const topSkills = skills.slice(0, 3);
    const topMcp = mcpServers.slice(0, 3);
    const merged: Array<{ readonly type: 'skill'; readonly item: SkillMarketEntry } | { readonly type: 'mcp'; readonly item: McpMarketEntry }> = [];
    const max = Math.max(topSkills.length, topMcp.length);
    for (let i = 0; i < max; i += 1) {
      if (topSkills[i]) merged.push({ type: 'skill', item: topSkills[i]! });
      if (topMcp[i]) merged.push({ type: 'mcp', item: topMcp[i]! });
    }
    return merged;
  })();

  return (
    <div className="flex flex-col gap-6" data-testid="marketplace-discover">
      {/* 类型筛选胶囊行 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('wb.market.spaceDiscover')}>
          {kindChips.map((chip) => {
            const active = kind === chip.id;
            const disabled = isSearching && chip.id !== 'all' && chip.count === 0;
            return (
              <button
                key={chip.id}
                type="button"
                aria-pressed={active}
                disabled={disabled}
                data-testid={`market-kind-chip-${chip.id}`}
                onClick={() => onKindChange(chip.id)}
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-body-sm transition-colors',
                  active
                    ? 'bg-ink font-medium text-canvas'
                    : 'text-ink-2 hover:bg-hover hover:text-ink',
                  disabled && 'pointer-events-none opacity-40',
                )}
              >
                <span>{chip.label}</span>
                {chip.count !== null ? (
                  <span className={cn('text-caption tabular-nums', active ? 'opacity-75' : 'text-ink-3')}>
                    {chip.count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        {/* 右侧刷新目录与安装插件按钮 */}
        {kind === 'plugins' ? (
          <div className="flex items-center gap-1.5">
            {onRefreshPlugins ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="plugins-refresh-btn"
                onClick={onRefreshPlugins}
                className="text-ink-2"
              >
                <RefreshIcon className="size-3" />
                <span>{t('wb.market.pluginRefresh')}</span>
              </Button>
            ) : null}
            {onOpenInstallPlugin ? (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                data-testid="discover-install-plugin-btn"
                onClick={onOpenInstallPlugin}
                className="gap-1"
              >
                <PlusIcon className="size-3" />
                <span>{t('wb.market.pluginInstall')}</span>
              </Button>
            ) : null}
          </div>
        ) : kind === 'skills' ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={Boolean(skillMarket?.loading)}
            data-testid="skill-market-refresh"
            onClick={onRefreshSkills}
            className="text-ink-2"
          >
            <RefreshIcon className={cn('size-3', skillMarket?.loading && 'animate-spin')} />
            <span>{t('wb.market.refresh')}</span>
          </Button>
        ) : kind === 'mcp' ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={Boolean(mcpMarket?.loading)}
            data-testid="mcp-market-refresh"
            onClick={onRefreshMcp}
            className="text-ink-2"
          >
            <RefreshIcon className={cn('size-3', mcpMarket?.loading && 'animate-spin')} />
            <span>{t('wb.market.refresh')}</span>
          </Button>
        ) : null}
      </div>

      {/* 单类型细分筛选栏（技能排序+分类 / MCP 分类） */}
      {kind === 'skills' ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1" data-testid="skill-market-categories">
            {SKILL_CATEGORIES.map((cat) => {
              const active = skillCategory === cat.id;
              return (
                <Button
                  key={cat.id}
                  type="button"
                  variant={active ? 'secondary' : 'ghost'}
                  size="xs"
                  data-testid={`skill-market-cat-${cat.id}`}
                  onClick={() => onSkillCategoryChange(cat.id)}
                  className={cn(active ? 'font-medium text-ink' : 'text-ink-3 hover:text-ink')}
                >
                  {t(cat.labelKey)}
                </Button>
              );
            })}
          </div>
          <div
            className="inline-flex items-center gap-0.5 rounded-lg bg-field/70 p-0.5 dark:bg-surface/80"
            data-testid="skill-market-sorts"
          >
            {SKILL_SORTS.map((sortOpt) => {
              const active = skillSort === sortOpt.id;
              return (
                <Button
                  key={sortOpt.id}
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={Boolean(skillMarket?.loading) || query.trim().length >= 2}
                  data-testid={`skill-market-sort-${sortOpt.id}`}
                  onClick={() => onSkillSortChange(sortOpt.id)}
                  className={cn(
                    'px-2.5',
                    active ? 'bg-canvas font-medium text-ink shadow-xs dark:bg-page/80' : 'text-ink-3 hover:text-ink',
                  )}
                >
                  {t(sortOpt.labelKey)}
                </Button>
              );
            })}
          </div>
        </div>
      ) : null}

      {kind === 'mcp' ? (
        <div className="flex flex-wrap items-center gap-1" data-testid="mcp-market-categories">
          {MCP_CATEGORIES.map((cat) => {
            const active = mcpCategory === cat.id;
            return (
              <Button
                key={cat.id}
                type="button"
                variant={active ? 'secondary' : 'ghost'}
                size="xs"
                data-testid={`mcp-market-cat-${cat.id}`}
                onClick={() => onMcpCategoryChange(cat.id)}
                className={cn(active ? 'font-medium text-ink' : 'text-ink-3 hover:text-ink')}
              >
                {t(cat.labelKey)}
              </Button>
            );
          })}
        </div>
      ) : null}

      {/* 内容区：搜索态 / 全部主题分区 / 技能全列表 / MCP 全列表 */}
      {isSearching ? (
        totalSearchCount === 0 ||
        (kind === 'plugins' && plugins.length === 0) ||
        (kind === 'skills' && skills.length === 0) ||
        (kind === 'mcp' && mcpServers.length === 0) ? (
          <div
            className="flex flex-col items-center gap-3 rounded-2xl bg-field/45 px-6 py-12 text-center dark:bg-surface/45"
            data-testid="market-search-empty"
          >
            <SearchIcon className="size-6 text-ink-3/70" />
            <div className="flex flex-col gap-1">
              <div className="text-body font-medium text-ink">{t('wb.market.emptySearchTitle')}</div>
              <div className="text-body-sm text-ink-3">{t('wb.market.emptySearchDesc', query.trim())}</div>
            </div>
            <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={onClearSearch}>
                {t('wb.market.clearSearch')}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={onOpenAddMcp}>
                <PlusIcon className="size-3.5" />
                <span>{t('wb.market.addMcp')}</span>
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={onOpenAddSkill}>
                <PlusIcon className="size-3.5" />
                <span>{t('wb.market.addSkillGit')}</span>
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-7">
            {(kind === 'all' || kind === 'plugins') && plugins.length > 0 ? (
              <section className="flex flex-col gap-3">
                <div className="flex items-baseline justify-between gap-2">
                  <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">
                    {t('wb.market.kindPlugins')}
                    <span className="ml-1.5 text-caption font-normal text-ink-3 tabular-nums">{plugins.length}</span>
                  </h2>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="plugin-market-grid">
                  {plugins.map((entry) => renderPluginCard(entry, false))}
                </div>
              </section>
            ) : null}
            {(kind === 'all' || kind === 'skills') && skills.length > 0 ? (
              <section className="flex flex-col gap-3">
                <div className="flex items-baseline justify-between gap-2">
                  <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">
                    {t('wb.market.kindSkills')}
                    <span className="ml-1.5 text-caption font-normal text-ink-3 tabular-nums">{skills.length}</span>
                  </h2>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="skill-market-grid">
                  {skills.map((entry) => renderSkillCard(entry, false))}
                </div>
              </section>
            ) : null}
            {(kind === 'all' || kind === 'mcp') && mcpServers.length > 0 ? (
              <section className="flex flex-col gap-3">
                <div className="flex items-baseline justify-between gap-2">
                  <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">
                    {t('wb.market.kindMcp')}
                    <span className="ml-1.5 text-caption font-normal text-ink-3 tabular-nums">
                      {mcpServers.length}
                    </span>
                  </h2>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="mcp-market-grid">
                  {mcpServers.map((entry) => renderMcpCard(entry, false))}
                </div>
                {mcpMarket?.hasMore && mcpMarket.nextCursor ? (
                  <div className="flex justify-center pt-1">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={Boolean(mcpMarket.loading)}
                      data-testid="mcp-market-load-more"
                      onClick={onLoadMoreMcp}
                    >
                      {mcpMarket.loading ? <SpinnerIcon className="size-3.5" /> : null}
                      <span>{t('wb.market.loadMoreMcp')}</span>
                    </Button>
                  </div>
                ) : null}
              </section>
            ) : null}
          </div>
        )
      ) : kind === 'all' ? (
        <div className="flex flex-col gap-8">
          {/* 官方与已安装插件分区 */}
          {plugins.length > 0 ? (
            <section className="flex flex-col gap-3" data-testid="market-section-plugins">
              <div className="flex items-baseline justify-between gap-3">
                <div>
                  <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">
                    {t('wb.market.sectionPlugins')}
                    <span className="ml-1.5 text-caption font-normal text-ink-3 tabular-nums">{plugins.length}</span>
                  </h2>
                  <p className="mt-0.5 mb-0 text-caption text-ink-3">{t('wb.market.pluginSectionSub')}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {onOpenInstallPlugin ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid="market-section-install-plugin"
                      onClick={onOpenInstallPlugin}
                      className="text-ink-2 hover:text-ink"
                    >
                      <PlusIcon className="size-3" />
                      <span>{t('wb.market.pluginInstall')}</span>
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="market-see-all-plugins"
                    onClick={() => onKindChange('plugins')}
                    className="shrink-0 text-ink-2 hover:text-ink"
                  >
                    <span>{t('wb.market.seeAll')}</span>
                    <ChevronRightIcon className="size-3.5" />
                  </Button>
                </div>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="plugin-market-grid">
                {plugins.map((entry) => renderPluginCard(entry, false))}
              </div>
            </section>
          ) : null}

          {/* 精选分区 */}
          {featuredItems.length > 0 ? (
            <section className="flex flex-col gap-3" data-testid="market-section-featured">
              <div className="flex items-baseline justify-between gap-3">
                <div>
                  <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">{t('wb.market.sectionFeatured')}</h2>
                  <p className="mt-0.5 mb-0 text-caption text-ink-3">{t('wb.market.sectionFeaturedSub')}</p>
                </div>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {featuredItems.map((entry) =>
                  entry.type === 'skill' ? renderSkillCard(entry.item, true) : renderMcpCard(entry.item, true),
                )}
              </div>
            </section>
          ) : null}

          {/* 热门技能分区 */}
          {skills.length > 0 ? (
            <section className="flex flex-col gap-3" data-testid="market-section-skills">
              <div className="flex items-baseline justify-between gap-3">
                <div>
                  <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">
                    {t('wb.market.sectionSkills')}
                    <span className="ml-1.5 text-caption font-normal text-ink-3 tabular-nums">{skills.length}</span>
                  </h2>
                  <p className="mt-0.5 mb-0 text-caption text-ink-3">{t('wb.market.sectionSkillsSub')}</p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="market-see-all-skills"
                  onClick={() => onKindChange('skills')}
                  className="shrink-0 text-ink-2 hover:text-ink"
                >
                  <span>{t('wb.market.seeAll')}</span>
                  <ChevronRightIcon className="size-3.5" />
                </Button>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="skill-market-grid">
                {skills.slice(0, 6).map((entry) => renderSkillCard(entry, false))}
              </div>
            </section>
          ) : null}

          {/* MCP 服务器分区 */}
          {mcpServers.length > 0 ? (
            <section className="flex flex-col gap-3" data-testid="market-section-mcp">
              <div className="flex items-baseline justify-between gap-3">
                <div>
                  <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">
                    {t('wb.market.sectionMcp')}
                    <span className="ml-1.5 text-caption font-normal text-ink-3 tabular-nums">
                      {mcpServers.length}
                      {mcpMarket?.hasMore ? '+' : ''}
                    </span>
                  </h2>
                  <p className="mt-0.5 mb-0 text-caption text-ink-3">{t('wb.market.sectionMcpSub')}</p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="market-see-all-mcp"
                  onClick={() => onKindChange('mcp')}
                  className="shrink-0 text-ink-2 hover:text-ink"
                >
                  <span>{t('wb.market.seeAll')}</span>
                  <ChevronRightIcon className="size-3.5" />
                </Button>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="mcp-market-grid">
                {mcpServers.slice(0, 6).map((entry) => renderMcpCard(entry, false))}
              </div>
            </section>
          ) : null}
        </div>
      ) : kind === 'plugins' ? (
        <div className="flex flex-col gap-4">
          {plugins.length === 0 ? (
            <div className="flex flex-col items-center gap-3 rounded-2xl bg-field/45 px-4 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/45">
              <span>{t('wb.market.pluginEmpty')}</span>
              {onOpenInstallPlugin ? (
                <Button type="button" variant="secondary" size="sm" onClick={onOpenInstallPlugin} className="gap-1">
                  <PlusIcon className="size-3.5" />
                  <span>{t('wb.market.pluginInstall')}</span>
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="plugin-market-grid">
              {plugins.map((entry) => renderPluginCard(entry, false))}
            </div>
          )}
        </div>
      ) : kind === 'skills' ? (
        <div className="flex flex-col gap-4">
          {skills.length === 0 ? (
            <div className="rounded-2xl bg-field/45 px-4 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/45">
              {t('settings.skills.market.empty')}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="skill-market-grid">
              {skills.map((entry) => renderSkillCard(entry, false))}
            </div>
          )}
          {skillMarket?.hasMore ? (
            <div className="flex justify-center pt-1">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={Boolean(skillMarket.loading)}
                data-testid="skill-market-load-more"
                onClick={onLoadMoreSkills}
              >
                {skillMarket.loading ? <SpinnerIcon className="size-3.5" /> : null}
                <span>{t('settings.skills.market.loadMore')}</span>
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        (() => {
          const officialMcp = mcpServers.filter((entry) => entry.isOfficial === true);
          const registryMcp = mcpServers.filter((entry) => entry.isOfficial !== true);
          const showSplitSections = officialMcp.length > 0 && (registryMcp.length > 0 || Boolean(mcpMarket?.hasMore));
          return (
            <div className="flex flex-col gap-7" data-testid="mcp-market-grid">
              {mcpServers.length === 0 ? (
                <div className="rounded-2xl bg-field/45 px-4 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/45">
                  {t('settings.mcp.market.empty')}
                </div>
              ) : showSplitSections ? (
                <>
                  <section className="flex flex-col gap-3" data-testid="mcp-section-official">
                    <div>
                      <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">
                        {t('wb.market.mcpSectionOfficial')}
                        <span className="ml-1.5 text-caption font-normal text-ink-3 tabular-nums">
                          {officialMcp.length}
                        </span>
                      </h2>
                      <p className="mt-0.5 mb-0 text-caption text-ink-3">{t('wb.market.mcpSectionOfficialSub')}</p>
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      {officialMcp.map((entry) => renderMcpCard(entry, false))}
                    </div>
                  </section>

                  {registryMcp.length > 0 ? (
                    <section className="flex flex-col gap-3" data-testid="mcp-section-registry">
                      <div>
                        <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">
                          {t('wb.market.mcpSectionRegistry')}
                          <span className="ml-1.5 text-caption font-normal text-ink-3 tabular-nums">
                            {registryMcp.length}
                            {mcpMarket?.hasMore ? '+' : ''}
                          </span>
                        </h2>
                        <p className="mt-0.5 mb-0 text-caption text-ink-3">{t('wb.market.mcpSectionRegistrySub')}</p>
                      </div>
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {registryMcp.map((entry) => renderMcpCard(entry, false))}
                      </div>
                    </section>
                  ) : null}
                </>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {mcpServers.map((entry) => renderMcpCard(entry, false))}
                </div>
              )}

              {mcpMarket?.hasMore && mcpMarket.nextCursor ? (
                <div className="flex justify-center pt-1">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={Boolean(mcpMarket.loading)}
                    data-testid="mcp-market-load-more"
                    onClick={onLoadMoreMcp}
                  >
                    {mcpMarket.loading ? <SpinnerIcon className="size-3.5" /> : null}
                    <span>{t('wb.market.loadMoreMcp')}</span>
                  </Button>
                </div>
              ) : null}
            </div>
          );
        })()
      )}
    </div>
  );
}
