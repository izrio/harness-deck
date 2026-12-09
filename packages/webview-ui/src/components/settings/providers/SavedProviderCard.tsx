import type { BackendView, ProviderView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { ArrowRightIcon, MoreIcon, PencilIcon, TrashIcon } from '../../icons.tsx';
import { ProviderVendorIcon } from './ProviderVendorIcon.tsx';

export function isProviderUsingGateway(provider: ProviderView, protocolGatewayEnabled: boolean): boolean {
  return (
    protocolGatewayEnabled &&
    Boolean(provider.openaiChatUrl?.trim() || provider.openaiResponsesUrl?.trim()) &&
    (provider.convertOpenaiToAnthropic === true || !provider.anthropicUrl?.trim())
  );
}

export function SavedProviderCard({
  provider,
  backends,
  workbenchAgents,
  protocolGatewayEnabled,
  editing,
  onEdit,
  onDelete,
}: {
  readonly provider: ProviderView;
  readonly backends: readonly BackendView[];
  readonly workbenchAgents: readonly { readonly id: string; readonly name: string }[];
  readonly protocolGatewayEnabled: boolean;
  readonly editing: boolean;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const t = useT();
  const usesGatewayConversion = isProviderUsingGateway(provider, protocolGatewayEnabled);
  const hasAnthropicUrl = Boolean(provider.anthropicUrl?.trim());
  const hasOpenaiUrl = Boolean(provider.openaiChatUrl?.trim() || provider.openaiResponsesUrl?.trim());

  const boundBackendNames = provider.boundBackendIds.map(
    (id) => backends.find((b) => b.id === id)?.name ?? id,
  );
  const boundWbNames = (provider.boundAgentIds ?? []).map(
    (id) => workbenchAgents.find((a) => a.id === id)?.name ?? id,
  );
  const allBoundNames = [...boundBackendNames, ...boundWbNames];
  const isBound = allBoundNames.length > 0;
  const isHighlighted = isBound || editing;

  return (
    <Card
      data-testid={`provider-card-${provider.id}`}
      className={cn(
        'flex flex-col justify-between gap-3 rounded-2xl border p-4 shadow-none transition-colors duration-150',
        isHighlighted
          ? 'bento-card-default'
          : 'border-line/75 bg-field/55 hover:border-line-strong hover:bg-field/80 dark:bg-surface/65 dark:hover:bg-surface/85 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]',
      )}
    >
      <div className="flex flex-col gap-3">
        {/* 顶部：品牌图标 + 名称/状态点/默认模型紧致锁组 + 菜单 */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <ProviderVendorIcon
              presetId={provider.presetId}
              name={provider.name}
              defaultModel={provider.defaultModel}
              size="lg"
              className="ring-1 ring-inset ring-line/55"
            />
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-body-sm leading-5 font-semibold text-ink" title={provider.name}>
                  {provider.name}
                </span>
                {isBound ? (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-green"
                    aria-hidden="true"
                  />
                ) : null}
                {!provider.hasApiKey ? (
                  <span className="inline-flex shrink-0 items-center gap-1 text-micro leading-none font-medium text-orange">
                    <span className="size-1.5 shrink-0 rounded-full bg-orange" />
                    <span>{t('settings.providers.apiKeyMissingBadge')}</span>
                  </span>
                ) : null}
              </div>
              {provider.defaultModel ? (
                <code
                  className="truncate font-mono text-caption leading-4 text-ink-3"
                  title={provider.defaultModel}
                >
                  {provider.defaultModel}
                </code>
              ) : null}
            </div>
          </div>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="shrink-0 text-ink-3 hover:text-ink"
                data-testid={`provider-actions-${provider.id}`}
                aria-label={t('common.moreActions')}
                title={t('common.moreActions')}
              >
                <MoreIcon className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-36">
              <DropdownMenuItem
                className="gap-2 text-body-sm"
                data-testid={`edit-provider-${provider.id}`}
                onSelect={onEdit}
              >
                <PencilIcon className="size-3.5 text-ink-2" />
                <span>{t('common.edit')}</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                className="gap-2 text-body-sm"
                data-testid={`delete-provider-${provider.id}`}
                onSelect={onDelete}
              >
                <TrashIcon className="size-3.5" />
                <span>{t('common.delete')}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {/* 中段：协议胶囊 + 模型数量 */}
        <div className="flex flex-wrap items-center gap-1.5">
          {usesGatewayConversion ? (
            <span className="inline-flex items-center rounded-md bg-accent-tint px-2 py-0.5 text-micro leading-4 font-medium text-accent-ink ring-1 ring-inset ring-brand/30">
              {t('settings.providers.convertedBadge')}
            </span>
          ) : hasAnthropicUrl ? (
            <span className="inline-flex items-center rounded-md bg-canvas/85 px-2 py-0.5 text-micro leading-4 font-medium text-ink-2 ring-1 ring-inset ring-line/55 dark:bg-page/60">
              {t('settings.providers.protoAnthropic')}
            </span>
          ) : hasOpenaiUrl ? (
            <span className="inline-flex items-center rounded-md bg-canvas/85 px-2 py-0.5 text-micro leading-4 font-medium text-ink-2 ring-1 ring-inset ring-line/55 dark:bg-page/60">
              {t('settings.providers.protoOpenai')}
            </span>
          ) : null}

          {provider.models.length > 0 ? (
            <span className="inline-flex items-center rounded-md bg-canvas/85 px-2 py-0.5 font-mono text-micro leading-4 text-ink-3 ring-1 ring-inset ring-line/55 tabular-nums dark:bg-page/60">
              {t('settings.providers.modelCount', provider.models.length)}
            </span>
          ) : null}
        </div>
      </div>

      {/* 底部极细分割脚栏：已绑定智能体标签，或未绑定快捷入口 */}
      <div className="flex min-h-6 flex-wrap items-center justify-between gap-2 border-t border-line/50 pt-2.5">
        {isBound ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {allBoundNames.map((name) => (
              <span
                key={name}
                className="inline-flex items-center rounded-md bg-canvas/85 px-2 py-0.5 text-micro leading-4 text-ink-2 dark:bg-page/55"
              >
                {name}
              </span>
            ))}
          </div>
        ) : (
          <>
            <span className="text-micro text-ink-3">{t('settings.providers.unbound')}</span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="-mr-1.5 gap-1 text-ink-3 hover:text-ink"
              data-testid={`provider-bind-cta-${provider.id}`}
              onClick={onEdit}
            >
              <span>{t('settings.providers.bindAction')}</span>
              <ArrowRightIcon className="size-3" />
            </Button>
          </>
        )}
      </div>
    </Card>
  );
}
