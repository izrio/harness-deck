/**
 * 市场 · 官方插件详情弹窗：
 * 展示插件专属品牌标志、核心双环能力亮点、内置 MCP 与工作台入口信息，支持一键启用/停用与直达打开。
 */
import type { InstalledPluginView, Locale } from '@harness-deck/shared';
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
import { useT } from '../../../i18n.ts';
import { CheckCircleIcon, PlugIcon, ShieldCheckIcon, SparklesIcon } from '../../icons.tsx';
import { MarketItemTile } from './MarketItemTile.tsx';

export interface PluginDetailDialogProps {
  readonly plugin: InstalledPluginView | undefined;
  readonly locale: Locale;
  readonly onClose: () => void;
  readonly onToggleEnabled: (plugin: InstalledPluginView, enabled: boolean) => void;
  readonly onOpenWorkbench?: (plugin: InstalledPluginView) => void;
}

export function PluginDetailDialog({
  plugin,
  locale,
  onClose,
  onToggleEnabled,
  onOpenWorkbench,
}: PluginDetailDialogProps) {
  const t = useT();
  if (!plugin) return null;

  const title = locale === 'zh' ? plugin.nameZh : plugin.nameEn;
  const tagline = locale === 'zh' ? plugin.taglineZh : plugin.taglineEn;
  const description = locale === 'zh' ? plugin.descriptionZh : plugin.descriptionEn;
  const highlights = locale === 'zh' ? plugin.highlightsZh : plugin.highlightsEn;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg" data-testid={`plugin-detail-dialog-${plugin.id}`}>
        <DialogHeader>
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
                <Badge variant="secondary" className="text-caption font-normal">
                  {t('wb.market.pluginOfficial')}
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
              </div>
            </div>
          </div>
        </DialogHeader>

        <div className="flex flex-col gap-4 py-1">
          <p className="m-0 text-body-sm leading-6 text-ink-2">{description}</p>

          <div className="flex flex-col gap-2 rounded-2xl bg-field/55 p-3.5 dark:bg-surface/65">
            <div className="text-[13px] font-semibold tracking-tight text-ink">{t('wb.market.pluginHighlights')}</div>
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {highlights.map((item) => (
                <li key={item} className="flex items-start gap-2 text-body-sm leading-5 text-ink-2">
                  <CheckCircleIcon className="mt-0.5 size-3.5 shrink-0 text-green" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <DialogFooter className="gap-2">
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
          <Button
            type="button"
            variant={plugin.enabled ? 'outline' : 'default'}
            size="sm"
            data-testid={`plugin-detail-toggle-${plugin.id}`}
            onClick={() => onToggleEnabled(plugin, !plugin.enabled)}
          >
            {plugin.enabled ? t('wb.market.pluginDisable') : t('wb.market.pluginEnable')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
