/**
 * 声明式第三方插件面板视图（F9）：
 * - `mode: 'cards'`：渲染插件声明的卡片网格与快捷动作按钮，点击派发 `invokePluginAction`；
 * - `mode: 'iframe'`：严格校验 `/^https?:\/\//i` 且插件声明 `'network'` 权限后，
 *   仅以 `sandbox="allow-scripts allow-forms"` + `referrerPolicy="no-referrer"` 沙盒挂载。
 */
import type { HaloPluginSource, InstalledPluginView } from '@harness-deck/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../../i18n.ts';
import { useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { AlertTriangleIcon, CloseIcon, ExternalLinkIcon, LockIcon, ShieldAlertIcon } from '../icons.tsx';
import { MarketItemTile } from './marketplace/MarketItemTile.tsx';

export interface PluginPanelViewProps {
  readonly pluginId: string;
  readonly onClose?: () => void;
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

const EMPTY_PLUGINS: readonly InstalledPluginView[] = [];

export function PluginPanelView({ pluginId, onClose }: PluginPanelViewProps) {
  const t = useT();
  const locale = useView((s) => s.locale);
  const plugins = useView((s) => s.extensions.plugins?.items ?? EMPTY_PLUGINS);
  const plugin = plugins.find((p) => p.id === pluginId);

  const sourceLabel = (source: HaloPluginSource) => {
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

  if (!plugin || !plugin.enabled) {
    return (
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3 bg-canvas p-8 text-center"
        data-testid="plugin-panel-missing"
      >
        <AlertTriangleIcon className="size-6 text-ink-3" />
        <div className="flex flex-col gap-1">
          <div className="text-body font-medium text-ink">{t('wb.pluginPanel.notFound')}</div>
          <div className="text-body-sm text-ink-3">{t('wb.pluginPanel.notFoundDesc')}</div>
        </div>
        {onClose ? (
          <Button type="button" variant="secondary" size="sm" onClick={onClose}>
            {t('wb.pluginPanel.close')}
          </Button>
        ) : null}
      </div>
    );
  }

  const title = (locale === 'zh' ? plugin.nameZh : plugin.nameEn) || plugin.name;
  const description =
    plugin.panel?.description ||
    (locale === 'zh' ? plugin.descriptionZh || plugin.taglineZh : plugin.descriptionEn || plugin.taglineEn);
  const source = resolvePluginSource(plugin);
  const panel = plugin.panel;

  const hasNetworkPermission = Boolean(plugin.permissions?.includes('network'));
  const hasSafeIframeUrl = isSafeHttpUrl(panel?.iframeUrl);
  const canRenderIframe = panel?.mode === 'iframe' && hasNetworkPermission && hasSafeIframeUrl;

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas"
      data-testid={`plugin-panel-view-${plugin.id}`}
    >
      {/* 面板页头 */}
      <header className="flex shrink-0 items-start justify-between gap-4 border-b border-line/55 px-6 py-4">
        <div className="flex min-w-0 items-start gap-3">
          <MarketItemTile kind="plugin" id={plugin.id} name={title} size="md" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="m-0 truncate text-[16px] leading-6 font-semibold tracking-tight text-ink">
                {panel?.title || title}
              </h1>
              <Badge
                variant={source === 'official' ? 'secondary' : 'outline'}
                className="text-caption font-normal"
                data-testid="plugin-panel-source-badge"
              >
                {sourceLabel(source)}
              </Badge>
              <Badge variant="outline" className="text-caption font-normal tabular-nums">
                v{plugin.version}
              </Badge>
            </div>
            {description ? (
              <p className="mt-1 mb-0 text-body-sm leading-5 text-ink-2">{description}</p>
            ) : null}
          </div>
        </div>
        {onClose ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="plugin-panel-close"
            aria-label={t('wb.pluginPanel.close')}
            onClick={onClose}
          >
            <CloseIcon className="size-3.5" />
          </Button>
        ) : null}
      </header>

      {/* 清单错误横幅 */}
      {plugin.error ? (
        <div
          className="mx-6 mt-4 flex items-start gap-2.5 rounded-xl bg-destructive/10 px-3.5 py-2.5 text-body-sm text-destructive"
          role="alert"
          data-testid="plugin-panel-error"
        >
          <ShieldAlertIcon className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 break-words">{plugin.error}</span>
        </div>
      ) : null}

      {/* 面板内容 */}
      {!panel ? (
        <div className="flex flex-1 items-center justify-center p-8 text-body-sm text-ink-3">
          {t('wb.pluginPanel.noPanel')}
        </div>
      ) : panel.mode === 'iframe' ? (
        canRenderIframe ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex shrink-0 items-center gap-2 border-b border-line/45 bg-field/45 px-6 py-2 text-caption text-ink-2 dark:bg-surface/45">
              <LockIcon className="size-3.5 shrink-0 text-ink-3" />
              <span className="min-w-0 flex-1 truncate">{t('wb.pluginPanel.sandboxNotice')}</span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="shrink-0 gap-1"
                onClick={() =>
                  postToHost({
                    type: 'openExternal',
                    payload: { url: panel.iframeUrl!.trim() },
                  })
                }
              >
                <ExternalLinkIcon className="size-3" />
                <span>{t('wb.market.pluginHomepage')}</span>
              </Button>
            </div>
            <iframe
              sandbox="allow-scripts allow-forms"
              referrerPolicy="no-referrer"
              src={panel.iframeUrl!.trim()}
              title={panel.title || title}
              data-testid="plugin-panel-iframe"
              className="min-h-0 w-full flex-1 border-0 bg-canvas"
            />
          </div>
        ) : (
          <div
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
            data-testid="plugin-panel-iframe-blocked"
          >
            <div className="flex size-11 items-center justify-center rounded-2xl bg-destructive/10 text-destructive">
              <ShieldAlertIcon className="size-5" />
            </div>
            <div className="flex max-w-md flex-col gap-1">
              <div className="text-body font-medium text-ink">{t('wb.pluginPanel.iframeBlockedTitle')}</div>
              <div className="text-body-sm text-ink-2">
                {!hasNetworkPermission
                  ? t('wb.pluginPanel.iframeBlockedNetwork')
                  : t('wb.pluginPanel.iframeBlockedProtocol')}
              </div>
            </div>
          </div>
        )
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-4 px-6 py-6 sm:px-8">
            {!panel.cards || panel.cards.length === 0 ? (
              <div
                className="rounded-2xl bg-field/45 px-4 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/45"
                data-testid="plugin-panel-empty-cards"
              >
                {t('wb.pluginPanel.emptyCards')}
              </div>
            ) : (
              <div
                className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"
                data-testid="plugin-panel-cards"
              >
                {panel.cards.map((card) => (
                  <article
                    key={card.id}
                    data-testid={`plugin-panel-card-${card.id}`}
                    className="flex min-w-0 flex-col justify-between gap-3 rounded-2xl bg-field/55 p-4 dark:bg-surface/65"
                  >
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <h2 className="m-0 min-w-0 flex-1 text-[14px] leading-5 font-semibold text-ink">
                          {card.title}
                        </h2>
                        {card.badge ? (
                          <Badge variant="secondary" className="shrink-0 text-caption font-normal">
                            {card.badge}
                          </Badge>
                        ) : null}
                      </div>
                      {card.subtitle ? (
                        <p className="m-0 text-body-sm leading-5 text-ink-2">{card.subtitle}</p>
                      ) : null}
                    </div>
                    {card.actions && card.actions.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {card.actions.map((action) => (
                          <Button
                            key={action.id}
                            type="button"
                            variant={action.kind === 'openUrl' ? 'outline' : 'secondary'}
                            size="xs"
                            data-testid={`plugin-panel-action-${card.id}-${action.id}`}
                            className="gap-1"
                            onClick={() =>
                              postToHost({
                                type: 'invokePluginAction',
                                payload: {
                                  pluginId: plugin.id,
                                  actionId: action.id,
                                  kind: action.kind,
                                  value: action.value,
                                },
                              })
                            }
                          >
                            {action.kind === 'openUrl' ? <ExternalLinkIcon className="size-3" /> : null}
                            <span>{action.label}</span>
                          </Button>
                        ))}
                      </div>
                    ) : null}
                  </article>
                ))}
              </div>
            )}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}
