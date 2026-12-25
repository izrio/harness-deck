/**
 * 市场 · 插件详情弹窗（兼容官方预置插件与用户/工作区声明式第三方插件，F9）：
 * - 展示来源徽章（Official / Local / Workspace）、作者/主页链接、清单错误横幅；
 * - 展示声明权限胶囊（network / mcp / secrets / commands / sidebar）；
 * - 声明密钥时提供安全录入与删除表单（仅展示「已配置」徽章，永不回显明文）；
 * - 展示贡献的 MCP 服务器与斜杠命令摘要；
 * - 底部支持启停、打开面板/协作圈与非官方插件卸载。
 */
import { useEffect, useState } from 'react';
import type {
  HaloPluginPermission,
  HaloPluginSource,
  InstalledPluginView,
  Locale,
} from '@harness-deck/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../../../i18n.ts';
import { set as setStoreState } from '../../../store/core.ts';
import { postToHost } from '../../../vscode.ts';
import {
  AlertTriangleIcon,
  CheckCircleIcon,
  CommandIcon,
  ExternalLinkIcon,
  GlobeIcon,
  KeyIcon,
  PlugIcon,
  SaveIcon,
  ShieldCheckIcon,
  SidebarIcon,
  SparklesIcon,
  TrashIcon,
} from '../../icons.tsx';
import { MarketItemTile } from './MarketItemTile.tsx';

export interface PluginDetailDialogProps {
  readonly plugin: InstalledPluginView | undefined;
  readonly locale: Locale;
  readonly onClose: () => void;
  readonly onToggleEnabled: (plugin: InstalledPluginView, enabled: boolean) => void;
  readonly onOpenWorkbench?: (plugin: InstalledPluginView) => void;
  readonly onOpenPanel?: (plugin: InstalledPluginView) => void;
  readonly onUninstall?: (plugin: InstalledPluginView) => void;
}

function resolvePluginSource(plugin: InstalledPluginView): HaloPluginSource {
  return plugin.source ?? (plugin.official ? 'official' : 'local');
}

function isSafeHttpUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!/^https?:\/\//iu.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function PermissionIcon({ permission }: { readonly permission: HaloPluginPermission }) {
  switch (permission) {
    case 'network':
      return <GlobeIcon className="size-3" />;
    case 'mcp':
      return <PlugIcon className="size-3" />;
    case 'secrets':
      return <KeyIcon className="size-3" />;
    case 'commands':
      return <CommandIcon className="size-3" />;
    case 'sidebar':
      return <SidebarIcon className="size-3" />;
  }
}

export function PluginDetailDialog({
  plugin,
  locale,
  onClose,
  onToggleEnabled,
  onOpenWorkbench,
  onOpenPanel,
  onUninstall,
}: PluginDetailDialogProps) {
  const t = useT();
  const [secretDrafts, setSecretDrafts] = useState<Readonly<Record<string, string>>>({});

  useEffect(() => {
    setSecretDrafts({});
  }, [plugin?.id]);

  if (!plugin) return null;

  const title = (locale === 'zh' ? plugin.nameZh : plugin.nameEn) || plugin.name;
  const tagline = locale === 'zh' ? plugin.taglineZh : plugin.taglineEn;
  const description = locale === 'zh' ? plugin.descriptionZh : plugin.descriptionEn;
  const highlights = locale === 'zh' ? plugin.highlightsZh : plugin.highlightsEn;
  const source = resolvePluginSource(plugin);
  const configuredSet = new Set(plugin.configuredSecrets ?? []);
  const hasSafeHomepage = isSafeHttpUrl(plugin.homepage);

  const sourceLabel = (s: HaloPluginSource) => {
    switch (s) {
      case 'official':
        return t('wb.market.pluginSourceOfficial');
      case 'workspace':
        return t('wb.market.pluginSourceWorkspace');
      case 'local':
      default:
        return t('wb.market.pluginSourceLocal');
    }
  };

  const permissionLabel = (perm: HaloPluginPermission) => {
    switch (perm) {
      case 'network':
        return t('wb.market.pluginPerm.network');
      case 'mcp':
        return t('wb.market.pluginPerm.mcp');
      case 'secrets':
        return t('wb.market.pluginPerm.secrets');
      case 'commands':
        return t('wb.market.pluginPerm.commands');
      case 'sidebar':
        return t('wb.market.pluginPerm.sidebar');
    }
  };

  const handleSaveSecret = (key: string) => {
    const raw = secretDrafts[key] ?? '';
    const trimmed = raw.trim();
    if (!trimmed) return;
    postToHost({
      type: 'savePluginSecret',
      payload: { pluginId: plugin.id, key, value: trimmed },
    });
    setSecretDrafts((prev) => ({ ...prev, [key]: '' }));
  };

  const handleDeleteSecret = (key: string) => {
    postToHost({
      type: 'deletePluginSecret',
      payload: { pluginId: plugin.id, key },
    });
    setSecretDrafts((prev) => ({ ...prev, [key]: '' }));
  };

  const handleOpenPanel = () => {
    if (onOpenPanel) {
      onOpenPanel(plugin);
    } else {
      setStoreState({ activePluginPanelId: plugin.id });
    }
    onClose();
  };

  const handleUninstall = () => {
    if (onUninstall) {
      onUninstall(plugin);
    } else {
      postToHost({ type: 'uninstallPlugin', payload: { id: plugin.id } });
    }
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
        data-testid={`plugin-detail-dialog-${plugin.id}`}
      >
        <DialogHeader className="shrink-0 px-6 pt-6 pb-3">
          <div className="flex items-start gap-3.5">
            <MarketItemTile kind="plugin" id={plugin.id} name={title} size="lg" />
            <div className="min-w-0 flex-1">
              <DialogTitle className="flex items-center gap-1.5 text-base">
                <span className="truncate">{title}</span>
                {plugin.official ? (
                  <ShieldCheckIcon className="size-4 shrink-0 text-accent-ink" aria-label={t('wb.market.verified')} />
                ) : null}
              </DialogTitle>
              <DialogDescription className="mt-1 text-body-sm text-ink-2">{tagline}</DialogDescription>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <Badge
                  variant={source === 'official' ? 'secondary' : 'outline'}
                  className="text-caption font-normal"
                  data-testid="plugin-detail-source-badge"
                >
                  {sourceLabel(source)}
                </Badge>
                <Badge variant="outline" className="text-caption font-normal tabular-nums">
                  v{plugin.version}
                </Badge>
                {plugin.contributedMcpName ? (
                  <Badge variant="outline" className="gap-1 text-caption font-normal">
                    <PlugIcon className="size-3" />
                    <span>{t('wb.market.pluginMcpBadge', plugin.contributedMcpName)}</span>
                  </Badge>
                ) : null}
                {plugin.workbenchModule ? (
                  <Badge variant="outline" className="gap-1 text-caption font-normal">
                    <SparklesIcon className="size-3" />
                    <span>{t('wb.market.pluginWorkbenchBadge')}</span>
                  </Badge>
                ) : null}
                {plugin.author ? (
                  <span className="text-caption text-ink-3" data-testid="plugin-detail-author">
                    {t('wb.market.pluginAuthor', plugin.author)}
                  </span>
                ) : null}
                {hasSafeHomepage ? (
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    data-testid="plugin-detail-homepage"
                    className="h-auto gap-1 p-0 text-caption"
                    onClick={() =>
                      postToHost({
                        type: 'openExternal',
                        payload: { url: plugin.homepage!.trim() },
                      })
                    }
                  >
                    <span>{t('wb.market.pluginHomepage')}</span>
                    <ExternalLinkIcon className="size-3" />
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        </DialogHeader>

        <ScrollArea className="min-h-0 flex-1 px-6">
          <div className="flex flex-col gap-4 py-2 pb-4">
            {/* 清单错误横幅 */}
            {plugin.error ? (
              <div
                className="flex items-start gap-2 rounded-xl bg-destructive/10 px-3.5 py-2.5 text-body-sm text-destructive"
                role="alert"
                data-testid="plugin-detail-error"
              >
                <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{t('wb.market.pluginErrorTitle')}</div>
                  <div className="mt-0.5 break-words opacity-90">{plugin.error}</div>
                </div>
              </div>
            ) : null}

            {description ? (
              <p className="m-0 text-body-sm leading-6 text-ink-2">{description}</p>
            ) : null}

            {/* 声明权限 */}
            {plugin.permissions && plugin.permissions.length > 0 ? (
              <div
                className="flex flex-col gap-2 rounded-2xl bg-field/55 p-3.5 dark:bg-surface/65"
                data-testid="plugin-detail-permissions"
              >
                <div className="text-[13px] font-semibold tracking-tight text-ink">
                  {t('wb.market.pluginPermissions')}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {plugin.permissions.map((perm) => (
                    <Badge
                      key={perm}
                      variant="outline"
                      data-testid={`plugin-perm-${perm}`}
                      className="gap-1 bg-canvas/70 text-caption font-normal text-ink-2 dark:bg-page/50"
                    >
                      <PermissionIcon permission={perm} />
                      <span>{permissionLabel(perm)}</span>
                    </Badge>
                  ))}
                </div>
              </div>
            ) : null}

            {/* 密钥管理 */}
            {plugin.secrets && plugin.secrets.length > 0 ? (
              <div
                className="flex flex-col gap-2.5 rounded-2xl bg-field/55 p-3.5 dark:bg-surface/65"
                data-testid="plugin-detail-secrets"
              >
                <div className="flex flex-col gap-0.5">
                  <div className="text-[13px] font-semibold tracking-tight text-ink">
                    {t('wb.market.pluginSecrets')}
                  </div>
                  <div className="text-caption text-ink-3">{t('wb.market.pluginSecretsHint')}</div>
                </div>
                <div className="flex flex-col divide-y divide-line/55">
                  {plugin.secrets.map((secret) => {
                    const isConfigured = configuredSet.has(secret.key);
                    const draft = secretDrafts[secret.key] ?? '';
                    return (
                      <div
                        key={secret.key}
                        className="flex flex-col gap-2 py-3 first:pt-1 last:pb-0"
                        data-testid={`plugin-secret-row-${secret.key}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="text-[13px] font-medium text-ink">{secret.label}</span>
                            <code className="rounded bg-canvas/80 px-1.5 py-0.5 text-micro text-ink-2 dark:bg-page/60">
                              {secret.key}
                            </code>
                            {secret.required ? (
                              <span className="text-micro text-orange">
                                {t('wb.market.pluginSecretRequired')}
                              </span>
                            ) : null}
                          </div>
                          <Badge
                            variant={isConfigured ? 'secondary' : 'outline'}
                            data-testid={`plugin-secret-status-${secret.key}`}
                            className="gap-1 text-caption font-normal"
                          >
                            {isConfigured ? <CheckCircleIcon className="size-3 text-green" /> : null}
                            <span>
                              {isConfigured
                                ? t('wb.market.pluginSecretConfigured')
                                : t('wb.market.pluginSecretMissing')}
                            </span>
                          </Badge>
                        </div>
                        {secret.description ? (
                          <div className="text-caption text-ink-3">{secret.description}</div>
                        ) : null}
                        <div className="flex items-center gap-2">
                          <Input
                            type="password"
                            size="sm"
                            autoComplete="off"
                            value={draft}
                            onChange={(e) =>
                              setSecretDrafts((prev) => ({ ...prev, [secret.key]: e.target.value }))
                            }
                            placeholder={
                              isConfigured
                                ? t('wb.market.pluginSecretUpdatePlaceholder')
                                : t('wb.market.pluginSecretPlaceholder')
                            }
                            aria-label={secret.label}
                            data-testid={`plugin-secret-input-${secret.key}`}
                            className="min-w-0 flex-1"
                          />
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={!draft.trim()}
                            data-testid={`plugin-secret-save-${secret.key}`}
                            onClick={() => handleSaveSecret(secret.key)}
                            className="shrink-0 gap-1"
                          >
                            <SaveIcon className="size-3.5" />
                            <span>{t('wb.market.pluginSecretSave')}</span>
                          </Button>
                          {isConfigured ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              data-testid={`plugin-secret-delete-${secret.key}`}
                              onClick={() => handleDeleteSecret(secret.key)}
                              className="shrink-0 gap-1 text-destructive hover:text-destructive"
                            >
                              <TrashIcon className="size-3.5" />
                              <span>{t('wb.market.pluginSecretDelete')}</span>
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {/* 贡献的 MCP 服务器 */}
            {plugin.mcpServers && plugin.mcpServers.length > 0 ? (
              <div
                className="flex flex-col gap-2 rounded-2xl bg-field/55 p-3.5 dark:bg-surface/65"
                data-testid="plugin-detail-mcp-servers"
              >
                <div className="text-[13px] font-semibold tracking-tight text-ink">
                  {t('wb.market.pluginMcpServers')}
                </div>
                <div className="flex flex-col divide-y divide-line/55">
                  {plugin.mcpServers.map((server) => (
                    <div key={server.name} className="flex items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
                      <div className="flex min-w-0 items-center gap-2">
                        <PlugIcon className="size-3.5 shrink-0 text-ink-3" />
                        <span className="truncate text-[13px] font-medium text-ink">{server.name}</span>
                      </div>
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="hidden max-w-44 truncate text-caption text-ink-3 sm:inline">
                          {server.transport === 'stdio' ? server.command : server.url}
                        </span>
                        <Badge variant="outline" className="shrink-0 text-caption font-normal uppercase">
                          {server.transport}
                        </Badge>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {/* 贡献的斜杠命令 */}
            {plugin.commands && plugin.commands.length > 0 ? (
              <div
                className="flex flex-col gap-2 rounded-2xl bg-field/55 p-3.5 dark:bg-surface/65"
                data-testid="plugin-detail-commands"
              >
                <div className="text-[13px] font-semibold tracking-tight text-ink">
                  {t('wb.market.pluginCommands')}
                </div>
                <div className="flex flex-col divide-y divide-line/55">
                  {plugin.commands.map((cmd) => (
                    <div key={cmd.name} className="flex flex-col gap-0.5 py-2 first:pt-0 last:pb-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <code className="text-[13px] font-medium text-ink">/{cmd.name}</code>
                        {cmd.hint ? <span className="text-caption text-ink-3">{cmd.hint}</span> : null}
                      </div>
                      <div className="text-caption text-ink-2">{cmd.description}</div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {/* 核心能力亮点 */}
            {highlights.length > 0 ? (
              <div className="flex flex-col gap-2 rounded-2xl bg-field/55 p-3.5 dark:bg-surface/65">
                <div className="text-[13px] font-semibold tracking-tight text-ink">
                  {t('wb.market.pluginHighlights')}
                </div>
                <ul className="m-0 flex list-none flex-col gap-2 p-0">
                  {highlights.map((item) => (
                    <li key={item} className="flex items-start gap-2 text-body-sm leading-5 text-ink-2">
                      <CheckCircleIcon className="mt-0.5 size-3.5 shrink-0 text-green" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {/* 安装路径 */}
            {!plugin.official && plugin.installPath ? (
              <div className="truncate text-caption text-ink-3" title={plugin.installPath}>
                {t('wb.market.pluginInstallPath', plugin.installPath)}
              </div>
            ) : null}
          </div>
        </ScrollArea>

        <DialogFooter className="shrink-0 gap-2 border-t border-line/55 px-6 py-4 sm:justify-between">
          <div>
            {!plugin.official ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                data-testid={`plugin-detail-uninstall-${plugin.id}`}
                onClick={handleUninstall}
                className="gap-1"
              >
                <TrashIcon className="size-3.5" />
                <span>{t('wb.market.pluginUninstall')}</span>
              </Button>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            {plugin.enabled && plugin.workbenchModule && onOpenWorkbench ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid={`plugin-detail-open-${plugin.id}`}
                onClick={() => {
                  onOpenWorkbench(plugin);
                  onClose();
                }}
              >
                {t('wb.market.openCircle')}
              </Button>
            ) : null}
            {plugin.enabled && plugin.panel ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid={`plugin-detail-open-panel-${plugin.id}`}
                onClick={handleOpenPanel}
              >
                {t('wb.market.pluginOpenPanel')}
              </Button>
            ) : null}
            <Button
              type="button"
              variant={plugin.enabled ? 'outline' : 'default'}
              size="sm"
              data-testid={`plugin-detail-toggle-${plugin.id}`}
              onClick={() => onToggleEnabled(plugin, !plugin.enabled)}
            >
              {plugin.enabled ? t('wb.market.pluginDisable') : t('wb.market.pluginEnable')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
