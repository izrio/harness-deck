/**
 * 市场 · 已安装空间（对齐 Kettu InstalledView）：
 * - 需要处理的 MCP 服务器（待 OAuth 登录 / 连接报错）置顶展示，支持一键授权或编辑修复；
 * - 类型筛选胶囊（全部 / 技能 / MCP 服务器）；
 * - 按「技能」「MCP 服务器」分组呈现，复用完整的启用开关、按 Agent 分配、文档预览、同步更新、探测与 OAuth 能力；
 * - 空态提供「去发现看看」与「从本机智能体导入」快捷入口。
 */
import type {
  HaloPluginSource,
  InstalledPluginView,
  InstalledSkillView,
  Locale,
  McpOAuthProgressView,
  McpServerConfig,
  McpServerStatusView,
} from '@harness-deck/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import {
  AlertTriangleIcon,
  DownloadIcon,
  KeyIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  RefreshIcon,
  SparklesIcon,
  StoreIcon,
  TrashIcon,
} from '../../icons.tsx';
import { McpServerCard } from '../../settings/mcp/McpServerCard.tsx';
import { InstalledSkillsTab } from '../../settings/skills/InstalledSkillsTab.tsx';
import { MarketItemTile } from './MarketItemTile.tsx';

export type InstalledKind = 'all' | 'plugins' | 'skills' | 'mcp';

export interface InstalledViewProps {
  readonly locale: Locale;
  readonly kind: InstalledKind;
  readonly onKindChange: (kind: InstalledKind) => void;
  readonly totalPlugins: number;
  readonly totalSkills: number;
  readonly totalMcp: number;
  readonly filteredPlugins: readonly InstalledPluginView[];
  readonly filteredSkills: readonly InstalledSkillView[];
  readonly filteredMcp: readonly McpServerConfig[];
  readonly mcpStatuses: Readonly<Record<string, McpServerStatusView>> | undefined;
  readonly mcpOAuthProgress: McpOAuthProgressView | undefined;
  readonly onGoDiscover: (kind?: 'all' | 'plugins' | 'skills' | 'mcp') => void;
  readonly onOpenPluginDetail: (plugin: InstalledPluginView) => void;
  readonly onTogglePluginEnabled: (plugin: InstalledPluginView, enabled: boolean) => void;
  readonly onOpenPluginWorkbench: (plugin: InstalledPluginView) => void;
  readonly onOpenPluginPanel?: (plugin: InstalledPluginView) => void;
  readonly onUninstallPlugin?: (plugin: InstalledPluginView) => void;
  readonly onOpenInstallPlugin?: () => void;
  readonly onRefreshPlugins?: () => void;
  readonly onOpenImportSkills: () => void;
  readonly onOpenImportMcp: () => void;
  readonly onToggleSkillEnabled: (skill: InstalledSkillView, enabled: boolean) => void;
  readonly onEditMcp: (server: McpServerConfig) => void;
  readonly onToggleMcpEnabled: (server: McpServerConfig, enabled: boolean) => void;
  readonly onDeleteMcp: (id: string) => void;
  readonly onProbeMcp: (id: string) => void;
  readonly onStartMcpOAuth: (id: string) => void;
  readonly onCancelMcpOAuth: (id: string) => void;
  readonly onRevokeMcpOAuth: (id: string) => void;
}

export function InstalledView(props: InstalledViewProps) {
  const {
    locale,
    kind,
    onKindChange,
    totalPlugins,
    totalSkills,
    totalMcp,
    filteredPlugins,
    filteredSkills,
    filteredMcp,
    mcpStatuses,
    mcpOAuthProgress,
    onGoDiscover,
    onOpenPluginDetail,
    onTogglePluginEnabled,
    onOpenPluginWorkbench,
    onOpenPluginPanel,
    onUninstallPlugin,
    onOpenInstallPlugin,
    onRefreshPlugins,
    onOpenImportSkills,
    onOpenImportMcp,
    onToggleSkillEnabled,
    onEditMcp,
    onToggleMcpEnabled,
    onDeleteMcp,
    onProbeMcp,
    onStartMcpOAuth,
    onCancelMcpOAuth,
    onRevokeMcpOAuth,
  } = props;
  const t = useT();

  const totalInstalled = totalPlugins + totalSkills + totalMcp;

  const attentionServers = filteredMcp.filter((server) => {
    if (!server.enabled) return false;
    const st = mcpStatuses?.[server.id];
    return st?.status === 'auth_required' || st?.status === 'error';
  });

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

  if (totalInstalled === 0) {
    return (
      <div
        className="flex flex-col items-center gap-4 rounded-2xl bg-field/45 px-6 py-12 text-center dark:bg-surface/45"
        data-testid="marketplace-installed-empty"
      >
        <div className="flex size-11 items-center justify-center rounded-2xl bg-canvas/90 text-ink-2 ring-1 ring-inset ring-line/55 dark:bg-page/70">
          <StoreIcon className="size-5" />
        </div>
        <div className="flex max-w-md flex-col gap-1">
          <div className="text-body font-medium text-ink">{t('wb.market.emptyInstalledTitle')}</div>
          <div className="text-body-sm text-ink-3">{t('wb.market.emptyInstalledDesc')}</div>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          <Button type="button" variant="default" size="sm" onClick={() => onGoDiscover('all')}>
            <SparklesIcon className="size-3.5" />
            <span>{t('wb.market.goDiscover')}</span>
          </Button>
          {onOpenInstallPlugin ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="installed-empty-install-plugin"
              onClick={onOpenInstallPlugin}
            >
              <PlusIcon className="size-3.5" />
              <span>{t('wb.market.pluginInstall')}</span>
            </Button>
          ) : null}
          <Button type="button" variant="secondary" size="sm" onClick={onOpenImportMcp}>
            <DownloadIcon className="size-3.5" />
            <span>{t('wb.market.importMcp')}</span>
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={onOpenImportSkills}>
            <DownloadIcon className="size-3.5" />
            <span>{t('wb.market.importSkills')}</span>
          </Button>
        </div>
      </div>
    );
  }

  const kindChips: readonly { readonly id: InstalledKind; readonly label: string; readonly count: number }[] = [
    { id: 'all', label: t('wb.market.kindAll'), count: totalInstalled },
    ...(totalPlugins > 0 || onOpenInstallPlugin
      ? [{ id: 'plugins' as const, label: t('wb.market.kindPlugins'), count: totalPlugins }]
      : []),
    { id: 'skills', label: t('wb.market.kindSkills'), count: totalSkills },
    { id: 'mcp', label: t('wb.market.kindMcp'), count: totalMcp },
  ];

  return (
    <div className="flex flex-col gap-7" data-testid="marketplace-installed">
      {/* 需要处理区块（待 OAuth 登录或连接报错的已启用 MCP 服务器） */}
      {attentionServers.length > 0 ? (
        <section className="flex flex-col gap-2.5" data-testid="marketplace-attention-section">
          <div>
            <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">
              {t('wb.market.sectionAttention')}
              <span className="ml-1.5 text-caption font-normal text-orange tabular-nums">
                {attentionServers.length}
              </span>
            </h2>
            <p className="mt-0.5 mb-0 text-caption text-ink-3">{t('wb.market.sectionAttentionSub')}</p>
          </div>
          <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
            {attentionServers.map((server) => {
              const st = mcpStatuses?.[server.id];
              const isAuth = st?.status === 'auth_required';
              return (
                <div key={server.id} className="flex items-center gap-3 py-3">
                  <MarketItemTile
                    kind="mcp"
                    id={server.id}
                    name={server.name}
                    {...(server.url ? { url: server.url } : {})}
                    size="sm"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] leading-5 font-medium text-ink">{server.name}</div>
                    <div className="truncate text-caption text-ink-3">
                      {isAuth
                        ? t('wb.market.attentionAuth')
                        : t('wb.market.attentionError', st?.error || 'error')}
                    </div>
                  </div>
                  {isAuth ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      onClick={() => onStartMcpOAuth(server.id)}
                    >
                      <KeyIcon className="size-3" />
                      <span>{t('wb.market.signIn')}</span>
                    </Button>
                  ) : (
                    <Button type="button" variant="secondary" size="xs" onClick={() => onEditMcp(server)}>
                      <PencilIcon className="size-3" />
                      <span>{t('wb.market.editConfig')}</span>
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* 类型筛选胶囊 */}
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('wb.market.spaceInstalled')}>
        {kindChips.map((chip) => {
          const active = kind === chip.id;
          return (
            <button
              key={chip.id}
              type="button"
              aria-pressed={active}
              data-testid={`market-installed-chip-${chip.id}`}
              onClick={() => onKindChange(chip.id)}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-body-sm transition-colors',
                active ? 'bg-ink font-medium text-canvas' : 'text-ink-2 hover:bg-hover hover:text-ink',
              )}
            >
              <span>{chip.label}</span>
              <span className={cn('text-caption tabular-nums', active ? 'opacity-75' : 'text-ink-3')}>
                {chip.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* 已安装插件分组（含已启用官方插件与全部第三方插件） */}
      {(kind === 'all' || kind === 'plugins') &&
      (totalPlugins > 0 || (kind === 'plugins' && Boolean(onOpenInstallPlugin))) ? (
        <section className="flex flex-col gap-3" data-testid="marketplace-installed-plugins">
          <div className="flex items-center justify-between gap-2">
            <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">
              {t('wb.market.kindPlugins')}
              <span className="ml-1.5 text-caption font-normal text-ink-3 tabular-nums">{totalPlugins}</span>
            </h2>
            <div className="flex items-center gap-1.5">
              {onRefreshPlugins ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="installed-plugins-refresh-btn"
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
                  data-testid="installed-install-plugin-btn"
                  onClick={onOpenInstallPlugin}
                  className="gap-1"
                >
                  <PlusIcon className="size-3" />
                  <span>{t('wb.market.pluginInstall')}</span>
                </Button>
              ) : null}
            </div>
          </div>
          {filteredPlugins.length === 0 ? (
            <div className="flex flex-col items-center gap-3 rounded-2xl bg-field/45 px-4 py-8 text-center text-body-sm text-ink-3 dark:bg-surface/45">
              <span>{t('wb.market.pluginEmpty')}</span>
              {onOpenInstallPlugin ? (
                <Button type="button" variant="secondary" size="sm" onClick={onOpenInstallPlugin} className="gap-1">
                  <PlusIcon className="size-3.5" />
                  <span>{t('wb.market.pluginInstall')}</span>
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
              {filteredPlugins.map((plugin) => {
                const title = (locale === 'zh' ? plugin.nameZh : plugin.nameEn) || plugin.name;
                const tagline =
                  (locale === 'zh' ? plugin.taglineZh : plugin.taglineEn) ||
                  (locale === 'zh' ? plugin.descriptionZh : plugin.descriptionEn);
                const source = resolvePluginSource(plugin);
                return (
                  <div
                    key={plugin.id}
                    className="flex items-center gap-3 py-3.5"
                    data-testid={`installed-plugin-row-${plugin.id}`}
                  >
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      onClick={() => onOpenPluginDetail(plugin)}
                    >
                      <MarketItemTile kind="plugin" id={plugin.id} name={title} size="sm" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[13px] leading-5 font-medium text-ink">{title}</span>
                          <Badge
                            variant={source === 'official' ? 'secondary' : 'outline'}
                            className="shrink-0 text-micro font-normal"
                          >
                            {pluginSourceLabel(source)}
                          </Badge>
                          {plugin.error ? (
                            <Badge variant="destructive" className="shrink-0 gap-1 text-micro font-normal">
                              <AlertTriangleIcon className="size-2.5" />
                              <span>{t('wb.market.pluginErrorBadge')}</span>
                            </Badge>
                          ) : null}
                        </div>
                        <div className="truncate text-caption text-ink-3">{plugin.error || tagline}</div>
                      </div>
                    </button>
                    {plugin.enabled && plugin.workbenchModule ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        data-testid={`installed-plugin-open-${plugin.id}`}
                        onClick={() => onOpenPluginWorkbench(plugin)}
                      >
                        {t('wb.market.openCircle')}
                      </Button>
                    ) : null}
                    {plugin.enabled && plugin.panel && onOpenPluginPanel ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        data-testid={`installed-plugin-open-panel-${plugin.id}`}
                        onClick={() => onOpenPluginPanel(plugin)}
                      >
                        {t('wb.market.pluginOpenPanel')}
                      </Button>
                    ) : null}
                    {!plugin.official && onUninstallPlugin ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        data-testid={`installed-plugin-uninstall-${plugin.id}`}
                        aria-label={t('wb.market.pluginUninstall')}
                        onClick={() => onUninstallPlugin(plugin)}
                        className="text-ink-3 hover:text-destructive"
                      >
                        <TrashIcon className="size-3.5" />
                      </Button>
                    ) : null}
                    <Switch
                      checked={plugin.enabled}
                      data-testid={`installed-plugin-switch-${plugin.id}`}
                      aria-label={title}
                      onCheckedChange={(checked) => onTogglePluginEnabled(plugin, checked)}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </section>
      ) : null}

      {/* 技能分组 */}
      {kind === 'all' || kind === 'skills' ? (
        <section className="flex flex-col gap-3" data-testid="marketplace-installed-skills">
          <div className="flex items-baseline justify-between gap-2">
            <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">
              {t('wb.market.kindSkills')}
              <span className="ml-1.5 text-caption font-normal text-ink-3 tabular-nums">{totalSkills}</span>
            </h2>
          </div>
          <InstalledSkillsTab
            totalCount={totalSkills}
            skills={filteredSkills}
            onOpenMarket={() => onGoDiscover('skills')}
            onToggleEnabled={onToggleSkillEnabled}
          />
        </section>
      ) : null}

      {/* MCP 服务器分组 */}
      {kind === 'all' || kind === 'mcp' ? (
        <section className="flex flex-col gap-3" data-testid="marketplace-installed-mcp">
          <div className="flex items-baseline justify-between gap-2">
            <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">
              {t('wb.market.kindMcp')}
              <span className="ml-1.5 text-caption font-normal text-ink-3 tabular-nums">{totalMcp}</span>
            </h2>
          </div>
          {totalMcp === 0 ? (
            <div
              className="flex flex-col items-center gap-3 rounded-2xl bg-field/45 px-4 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/45"
              data-testid="mcp-empty"
            >
              <PlugIcon className="size-5 text-ink-3/70" />
              <span>{t('settings.mcp.empty')}</span>
              <Button type="button" variant="secondary" size="xs" onClick={() => onGoDiscover('mcp')}>
                <SparklesIcon className="size-3" />
                <span>{t('wb.market.goDiscover')}</span>
              </Button>
            </div>
          ) : filteredMcp.length === 0 ? (
            <div
              className="rounded-2xl bg-field/45 px-4 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/45"
              data-testid="mcp-search-empty"
            >
              {t('settings.mcp.searchEmpty')}
            </div>
          ) : (
            <div
              className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 dark:bg-surface/65"
              data-testid="mcp-installed-grid"
            >
              {filteredMcp.map((server) => (
                <McpServerCard
                  key={server.id}
                  server={server}
                  status={mcpStatuses?.[server.id]}
                  oauthProgress={mcpOAuthProgress?.serverId === server.id ? mcpOAuthProgress : undefined}
                  openEdit={onEditMcp}
                  toggleServerEnabled={onToggleMcpEnabled}
                  deleteServer={onDeleteMcp}
                  onProbe={onProbeMcp}
                  onStartOAuth={onStartMcpOAuth}
                  onCancelOAuth={onCancelMcpOAuth}
                  onRevokeOAuth={onRevokeMcpOAuth}
                />
              ))}
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
