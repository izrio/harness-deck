import type { BackendView, ProviderCooldownStatus, ProviderView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { ValuePill } from '../../beautifului/index.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  ChevronRightIcon,
  GlobeIcon,
  KeyIcon,
  MoreIcon,
  PencilIcon,
  RotateCcwIcon,
  RouteIcon,
  TrashIcon,
} from '../../icons.tsx';
import { ProviderVendorIcon } from './ProviderVendorIcon.tsx';

export function isProviderUsingGateway(provider: ProviderView, protocolGatewayEnabled: boolean): boolean {
  return (
    protocolGatewayEnabled &&
    Boolean(
      provider.openaiChatUrl?.trim() ||
        provider.openaiResponsesUrl?.trim() ||
        provider.geminiUrl?.trim(),
    ) &&
    (provider.convertOpenaiToAnthropic === true || !provider.anthropicUrl?.trim())
  );
}

function extractPrimaryHost(provider: ProviderView): string | undefined {
  const raw =
    provider.anthropicUrl?.trim() ||
    provider.openaiChatUrl?.trim() ||
    provider.openaiResponsesUrl?.trim() ||
    provider.geminiUrl?.trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return raw;
  }
}

export function SavedProviderCard({
  provider,
  backends,
  workbenchAgents,
  allProviders,
  protocolGatewayEnabled,
  cooldown,
  editing,
  onEdit,
  onDelete,
  onResetCooldown,
}: {
  readonly provider: ProviderView;
  readonly backends: readonly BackendView[];
  readonly workbenchAgents: readonly { readonly id: string; readonly name: string }[];
  readonly allProviders?: readonly ProviderView[];
  readonly protocolGatewayEnabled: boolean;
  readonly cooldown?: ProviderCooldownStatus;
  readonly editing: boolean;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
  readonly onResetCooldown?: () => void;
}) {
  const t = useT();
  const usesGatewayConversion = isProviderUsingGateway(provider, protocolGatewayEnabled);
  const isLocalGateway = provider.presetId === 'magpie' || provider.presetId === 'cliproxyapi';
  const hasAnthropicUrl = Boolean(provider.anthropicUrl?.trim());
  const hasOpenaiUrl = Boolean(provider.openaiChatUrl?.trim() || provider.openaiResponsesUrl?.trim());
  const hasGeminiUrl = Boolean(provider.geminiUrl?.trim());

  const boundBackends = provider.boundBackendIds.map((id) => {
    const found = backends.find((b) => b.id === id);
    return found ?? { id, name: id };
  });
  const boundWbAgents = (provider.boundAgentIds ?? []).map((id) => ({
    id,
    name: workbenchAgents.find((a) => a.id === id)?.name ?? id,
  }));
  const isBound = boundBackends.length > 0 || boundWbAgents.length > 0;

  const primaryHost = extractPrimaryHost(provider);
  const firstFallbackId = provider.fallbackProviderIds?.[0];
  const firstFallbackName = firstFallbackId
    ? (allProviders?.find((p) => p.id === firstFallbackId)?.name ?? firstFallbackId)
    : undefined;

  const multiKeyCount = (provider.activeKeyCount ?? 0) > 1 ? provider.activeKeyCount! : 0;
  const mappingCount = provider.modelMapping?.length ?? 0;
  const proxyBadge =
    provider.proxyMode === 'direct'
      ? { label: t('settings.providers.gov.proxyBadgeDirect'), tone: 'neutral' as const, title: undefined }
      : provider.proxyMode === 'custom' && provider.proxyUrl?.trim()
        ? {
            label: t('settings.providers.gov.proxyBadgeCustom'),
            tone: 'accent' as const,
            title: provider.proxyUrl.trim(),
          }
        : undefined;
  const customPriceRate =
    provider.priceRate !== undefined && Number.isFinite(provider.priceRate) && provider.priceRate !== 1
      ? Number(provider.priceRate.toFixed(2))
      : undefined;

  const protocolPill = usesGatewayConversion
    ? {
        label: t('settings.providers.convertedBadge'),
        className: 'bg-accent-tint text-accent-ink ring-1 ring-inset ring-brand/30',
      }
    : isLocalGateway
      ? {
          label: t('settings.providers.localGatewayTag'),
          className: 'bg-field/80 text-ink-2 ring-1 ring-inset ring-line/60 dark:bg-page/60',
        }
      : hasAnthropicUrl
        ? {
            label: t('settings.providers.protoAnthropic'),
            className: 'bg-field/80 text-ink-2 ring-1 ring-inset ring-line/60 dark:bg-page/60',
          }
        : hasOpenaiUrl
          ? {
              label: t('settings.providers.protoOpenai'),
              className: 'bg-field/80 text-ink-2 ring-1 ring-inset ring-line/60 dark:bg-page/60',
            }
          : hasGeminiUrl
            ? {
                label: t('settings.providers.protoGemini'),
                className: 'bg-field/80 text-ink-2 ring-1 ring-inset ring-line/60 dark:bg-page/60',
              }
            : undefined;

  const metaParts: Array<{ readonly key: string; readonly label: string; readonly mono?: boolean }> = [];
  if (primaryHost) metaParts.push({ key: 'host', label: primaryHost });
  if (provider.models.length > 0) {
    metaParts.push({ key: 'models', label: t('settings.providers.modelCount', provider.models.length) });
  }
  if (provider.defaultModel) {
    metaParts.push({ key: 'default', label: provider.defaultModel, mono: true });
  }
  if (firstFallbackName) {
    metaParts.push({
      key: 'fallback',
      label: t('settings.providers.fallbackArrow', firstFallbackName),
    });
  }

  return (
    <div
      data-testid={`provider-card-${provider.id}`}
      data-bound={isBound ? 'true' : 'false'}
      className={cn(
        'group/prov flex items-start gap-3 px-4 py-3.5 transition-colors duration-150',
        editing
          ? 'bg-accent-tint/25 hover:bg-accent-tint/35 dark:bg-accent-tint/15 dark:hover:bg-accent-tint/25'
          : 'hover:bg-hover/40 dark:hover:bg-hover/30',
      )}
    >
      {/* 左侧品牌图标，与名称及元信息顶部对齐 */}
      <button
        type="button"
        onClick={onEdit}
        aria-label={provider.name}
        className="mt-0.5 shrink-0 cursor-pointer rounded-md focus-visible:ring-2 focus-visible:ring-brand/45 focus-visible:outline-none"
      >
        <ProviderVendorIcon
          presetId={provider.presetId}
          name={provider.name}
          defaultModel={provider.defaultModel}
          size="md"
          className="ring-1 ring-inset ring-line/55"
        />
      </button>

      {/* 主体内容列：顶行左右分栏（信息 | 状态与操作），底行左对齐绑定智能体与冷却状态 */}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex items-start justify-between gap-3">
          <button
            type="button"
            onClick={onEdit}
            className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-md text-left focus-visible:ring-2 focus-visible:ring-brand/45 focus-visible:outline-none"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="truncate text-body-sm leading-5 font-semibold text-ink" title={provider.name}>
                {provider.name}
              </span>
              {protocolPill ? (
                <span
                  className={cn(
                    'inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-micro leading-4 font-medium',
                    protocolPill.className,
                  )}
                >
                  {protocolPill.label}
                </span>
              ) : null}
              {multiKeyCount > 1 ? (
                <ValuePill
                  tone="accent"
                  data-testid={`provider-badge-keys-${provider.id}`}
                  className="shrink-0 px-1.5 py-0 font-mono text-micro tabular-nums"
                >
                  <KeyIcon className="size-2.5 shrink-0" />
                  <span>{t('settings.providers.gov.keyPoolBadge', multiKeyCount)}</span>
                </ValuePill>
              ) : null}
              {proxyBadge ? (
                <ValuePill
                  tone={proxyBadge.tone}
                  data-testid={`provider-badge-proxy-${provider.id}`}
                  title={proxyBadge.title}
                  className="shrink-0 px-1.5 py-0 text-micro"
                >
                  <GlobeIcon className="size-2.5 shrink-0" />
                  <span>{proxyBadge.label}</span>
                </ValuePill>
              ) : null}
              {customPriceRate !== undefined ? (
                <ValuePill
                  tone={customPriceRate < 1 ? 'green' : 'orange'}
                  data-testid={`provider-badge-price-${provider.id}`}
                  className="shrink-0 px-1.5 py-0 font-mono text-micro tabular-nums"
                >
                  <span>{t('settings.providers.gov.priceRateBadge', customPriceRate)}</span>
                </ValuePill>
              ) : null}
              {mappingCount > 0 ? (
                <ValuePill
                  tone="neutral"
                  data-testid={`provider-badge-mapping-${provider.id}`}
                  className="shrink-0 px-1.5 py-0 font-mono text-micro tabular-nums"
                >
                  <RouteIcon className="size-2.5 shrink-0" />
                  <span>{t('settings.providers.gov.modelMappingBadge', mappingCount)}</span>
                </ValuePill>
              ) : null}
            </div>
            {metaParts.length > 0 ? (
              <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-caption leading-4 text-ink-3">
                {metaParts.map((part, idx) => (
                  <span key={part.key} className="inline-flex min-w-0 items-center gap-1.5">
                    {idx > 0 ? (
                      <span aria-hidden="true" className="text-ink-3/50">
                        ·
                      </span>
                    ) : null}
                    <span
                      className={cn('truncate', part.mono && 'font-mono text-ink-2')}
                      title={part.label}
                    >
                      {part.label}
                    </span>
                  </span>
                ))}
              </div>
            ) : null}
          </button>

          {/* 右上固定区：密钥状态点 + 展开箭头 + 更多操作菜单 */}
          <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
            {provider.hasApiKey ? (
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-caption text-ink-2">
                <span className="size-1.5 shrink-0 rounded-full bg-green" aria-hidden="true" />
                <span>{t('settings.providers.keyReadyMasked')}</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-caption font-medium text-orange">
                <span className="size-1.5 shrink-0 rounded-full bg-orange" aria-hidden="true" />
                <span>{t('settings.providers.apiKeyMissingBadge')}</span>
              </span>
            )}

            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="shrink-0 text-ink-3 hover:text-ink"
              aria-label={t('common.edit')}
              title={t('common.edit')}
              onClick={onEdit}
            >
              <ChevronRightIcon className="size-3.5" />
            </Button>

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
        </div>

        {/* 底行：冷却提示 & 绑定智能体芯片，与标题左缘对齐 */}
        <div className="flex flex-wrap items-center gap-1.5">
          {cooldown ? (
            <div className="flex items-center gap-1.5">
              <span
                className="inline-flex items-center gap-1 rounded-md bg-orange-tint px-2 py-0.5 text-micro leading-4 font-medium text-orange ring-1 ring-inset ring-orange/25"
                title={cooldown.reason}
              >
                <AlertTriangleIcon className="size-3 shrink-0" />
                <span>{t('settings.providers.cooldownShort')}</span>
                {cooldown.reason ? (
                  <span className="max-w-28 truncate font-mono opacity-85">{cooldown.reason}</span>
                ) : null}
              </span>
              {onResetCooldown ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid={`provider-cooldown-reset-inline-${provider.id}`}
                  onClick={onResetCooldown}
                >
                  <RotateCcwIcon className="size-3" />
                  <span>{t('settings.providers.cooldownReset')}</span>
                </Button>
              ) : null}
            </div>
          ) : null}

          {isBound ? (
            <>
              {boundBackends.map((backend) => (
                <span
                  key={`backend-${backend.id}`}
                  className="inline-flex items-center gap-1.5 rounded-md border border-line/60 bg-canvas/85 px-2 py-0.5 text-micro leading-4 font-medium text-ink-2 dark:bg-page/55"
                >
                  <BackendLogo backend={backend} size="sm" />
                  <span>{backend.name}</span>
                </span>
              ))}
              {boundWbAgents.map((agent) => (
                <span
                  key={`wb-${agent.id}`}
                  className="inline-flex items-center rounded-md border border-line/60 bg-canvas/85 px-2 py-0.5 text-micro leading-4 font-medium text-ink-2 dark:bg-page/55"
                >
                  {agent.name}
                </span>
              ))}
            </>
          ) : (
            <div className="flex items-center gap-1">
              <span className="text-caption text-ink-3">{t('settings.providers.unbound')}</span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="gap-1 px-1.5 text-ink-3 hover:text-ink"
                data-testid={`provider-bind-cta-${provider.id}`}
                onClick={onEdit}
              >
                <span>{t('settings.providers.bindAction')}</span>
                <ArrowRightIcon className="size-3" />
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
