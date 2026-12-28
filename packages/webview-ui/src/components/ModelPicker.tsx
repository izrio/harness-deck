/**
 * 模型选择（上方列表选模型 + 下方滑块调思考等级）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { backendCapabilities, isProviderReadyForBackend, type ModelOption, type RoutingGroupView } from '@harness-deck/shared';
import { openSettingsPage, useView } from '../store.ts';
import { postToHost } from '../vscode.ts';
import { cn } from '../lib/utils.ts';
import { focusActiveMenuRow, GlideMenu } from './beautifului/index.ts';
import { CheckIcon, ChevronDownIcon, KeyIcon, RouteIcon, SettingsIcon, SpinnerIcon, UsersIcon } from './icons.tsx';
import { ModelVendorLogo } from './ModelVendorLogo.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT, type MessageKey } from '../i18n.ts';

const keyOf = (o: { provider: string; model: string }) => `${o.provider}/${o.model}`;
const EMPTY_ROUTING_GROUPS: readonly RoutingGroupView[] = [];

/** 计费倍率统一显示为两位小数，与 CodeBuddy `/model` 面板一致。 */
const formatMultiplier = (multiplier?: number): string | undefined =>
  multiplier === undefined ? undefined : `${multiplier.toFixed(2)}x`;

export interface ModelPickerSelection {
  readonly provider?: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

export interface ModelPickerProps {
  readonly disabled: boolean;
  /** 受控模式：用于新建任务等独立场景，选中后回传而非直接修改当前会话模型。 */
  readonly value?: ModelPickerSelection | undefined;
  readonly options?: readonly ModelOption[];
  readonly onSelect?: (selection: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }) => void;
  readonly hideChannelSwitcher?: boolean;
  readonly loading?: boolean;
  readonly placeholder?: string;
  readonly testId?: string;
}

export function ModelPicker({
  disabled,
  value,
  options: controlledOptions,
  onSelect: onControlledSelect,
  hideChannelSwitcher = false,
  loading: controlledLoading = false,
  placeholder,
  testId = 'model-picker',
}: ModelPickerProps) {
  const storeModels = useView((s) => s.models);
  const session = useView((s) => s.session);
  const tabs = useView((s) => s.tabs);
  const backends = useView((s) => s.backends);
  const providers = useView((s) => s.providers);
  const accounts = useView((s) => s.accounts);
  const [open, setOpen] = useState(false);
  const [channelExpanded, setChannelExpanded] = useState(false);
  const close = useCallback(() => {
    setOpen(false);
    setChannelExpanded(false);
  }, []);
  const t = useT();
  const isControlled = onControlledSelect !== undefined;
  const activeBackend = useMemo(
    () => backends.items.find((b) => b.id === backends.active),
    [backends.items, backends.active],
  );
  const activeBackendSupportsProviders = useMemo(() => {
    if (!activeBackend) return false;
    const caps = activeBackend.capabilities ?? backendCapabilities(activeBackend);
    return caps.protocols.kind === 'supported';
  }, [activeBackend]);
  const rawOptions = controlledOptions ?? storeModels.options;
  const routingGroups = providers.routingGroups ?? EMPTY_ROUTING_GROUPS;
  const routingGroupByModel = useMemo(() => {
    const map = new Map<string, RoutingGroupView>();
    for (const g of routingGroups) {
      map.set(g.virtualModelId, g);
    }
    return map;
  }, [routingGroups]);

  const activeChannel =
    session.channel ?? (activeBackend ? (accounts.channels[activeBackend.id] ?? activeBackend.activeChannel) : undefined);

  const effectiveOptions = useMemo(() => {
    if (isControlled || routingGroups.length === 0) return rawOptions;
    if (!activeBackendSupportsProviders || activeChannel?.mode !== 'provider') return rawOptions;
    if (rawOptions.length === 0) return rawOptions;
    const groupHeading = t('settings.routing.modelPickerGroup');
    const virtualOptions: ModelOption[] = routingGroups.map((g) => {
      const strategyLabel = t(`settings.routing.strategy.${g.strategy}` as MessageKey);
      return {
        provider: 'group',
        model: g.virtualModelId,
        name: g.name,
        group: groupHeading,
        description: g.description
          ? `${g.virtualModelId} · ${strategyLabel} · ${g.description}`
          : `${g.virtualModelId} · ${strategyLabel}`,
        efforts: [],
      };
    });
    const seen = new Set<string>(virtualOptions.map(keyOf));
    const merged: ModelOption[] = [...virtualOptions];
    for (const o of rawOptions) {
      const k = keyOf(o);
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(o);
    }
    return merged;
  }, [isControlled, routingGroups, rawOptions, activeBackendSupportsProviders, activeChannel?.mode, t]);

  const options = effectiveOptions;
  const current = isControlled ? value : storeModels.current;
  const option = options.find((o) =>
    current
      ? o.model === current.model &&
        (current.model.startsWith('group/')
          ? o.provider === 'group'
          : current.provider
            ? o.provider === current.provider
            : true)
      : false,
  );
  const effort = option?.efforts.find((e) => e.id === current?.reasoningEffort);
  const loading = isControlled
    ? controlledLoading && options.length === 0
    : options.length === 0 && !storeModels.needsApiKey;
  const label = option
    ? `${option.name}${effort && option.efforts.length > 1 ? ` · ${effort.name}` : ''}`
    : loading
      ? t('model.loading')
      : (current?.model ?? placeholder ?? t('model.default'));
  const rate = formatMultiplier(option?.multiplier);
  const isCurrentGroup =
    Boolean(current?.model.startsWith('group/')) || (option?.provider ?? current?.provider) === 'group';
  const backendAccounts = useMemo(
    () => (activeBackend ? accounts.items.filter((a) => a.backendId === activeBackend.id) : []),
    [accounts.items, activeBackend],
  );
  const compatibleProviders = useMemo(() => {
    if (!activeBackend || !activeBackendSupportsProviders) return [];
    return providers.items.filter((p) =>
      isProviderReadyForBackend(p, activeBackend, { protocolGatewayEnabled: providers.protocolGatewayEnabled === true }),
    );
  }, [activeBackend, activeBackendSupportsProviders, providers.items, providers.protocolGatewayEnabled]);

  const channelSummary = useMemo(() => {
    if (!activeBackend) return undefined;
    if (activeChannel?.mode === 'provider') {
      const p = providers.items.find((item) => item.id === activeChannel.providerId);
      return p ? t('model.channel.provider', p.name) : undefined;
    }
    const targetAccId = activeChannel?.accountId ?? `system:${activeBackend.id}`;
    const acc = backendAccounts.find((a) => a.id === targetAccId);
    return acc ? t('model.channel.official', acc.label) : undefined;
  }, [activeBackend, activeChannel, providers.items, backendAccounts, t]);

  const showChannelSwitcher =
    !hideChannelSwitcher &&
    !isControlled &&
    Boolean(activeBackend && (backendAccounts.length > 0 || compatibleProviders.length > 0));

  const select = useCallback(
    (o: ModelOption, reasoningEffort?: string, shouldClose = false) => {
      if (shouldClose) close();
      if (onControlledSelect) {
        onControlledSelect({
          provider: o.provider,
          model: o.model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        });
        return;
      }
      postToHost({
        type: 'selectModel',
        payload: { provider: o.provider, model: o.model, ...(reasoningEffort ? { reasoningEffort } : {}) },
      });
    },
    [close, onControlledSelect],
  );

  const isCurrent = (o: ModelOption) =>
    Boolean(
      current &&
        o.model === current.model &&
        (current.model.startsWith('group/')
          ? o.provider === 'group'
          : current.provider
            ? o.provider === current.provider
            : true),
    );
  const groups = [...new Set(options.map((o) => o.group))];
  const showEfforts = Boolean(option && option.efforts.length > 1);

  return (
    <div className="model-picker relative flex min-w-0 items-center">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="toolbar-button flex h-ctl-xs max-w-full items-center gap-1.5 rounded-control px-2 text-body-sm leading-4 font-medium text-ink-2 transition-colors duration-150 hover:bg-hover hover:text-ink disabled:cursor-default disabled:opacity-55 @max-[480px]/composer:gap-1 @max-[480px]/composer:px-1.5"
            disabled={disabled || options.length === 0}
            title={t('model.switch')}
            data-testid={testId}
          >
            {loading && !option ? (
              <SpinnerIcon className="size-3.5 shrink-0 text-ink-3" />
            ) : isCurrentGroup ? (
              <RouteIcon className="size-3.5 shrink-0 text-brand" data-testid="model-picker-group-icon" />
            ) : (
              <ModelVendorLogo
                provider={option?.provider ?? current?.provider}
                model={option?.model ?? current?.model}
                name={option?.name}
                group={option?.group}
                className="size-3.5 shrink-0"
              />
            )}
            <span className="toolbar-button__text min-w-0 truncate leading-4">
              {option ? (
                <>
                  {option.name}
                  {effort && option.efforts.length > 1 ? (
                    <span className="font-normal text-ink-3 @max-[380px]/composer:hidden"> · {effort.name}</span>
                  ) : null}
                </>
              ) : (
                label
              )}
            </span>
            {rate ? (
              <span
                className="toolbar-button__rate ml-0.5 shrink-0 text-caption leading-4 font-normal tabular-nums text-ink-3 @max-[440px]/composer:hidden"
                title={t('model.rate')}
                data-testid="model-picker-rate"
              >
                {rate}
              </span>
            ) : null}
            <ChevronDownIcon className="-ml-0.5 size-3 shrink-0 text-ink-3" />
          </button>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          aria-label={t('model.select')}
          onOpenAutoFocus={focusActiveMenuRow}
          className="model-menu flex max-h-[min(34rem,var(--radix-popover-content-available-height,80dvh),80dvh)] w-auto min-w-[260px] max-w-[min(360px,calc(100vw-16px))] flex-col overflow-hidden rounded-xl p-0 shadow-overlay"
        >
          {showChannelSwitcher && activeBackend ? (
            <div className="shrink-0 border-b border-line px-2 py-1.5" data-testid="model-channel-switcher">
              <button
                type="button"
                data-testid="model-channel-toggle"
                onClick={() => setChannelExpanded((v) => !v)}
                className="flex w-full items-center justify-between gap-2 rounded-chip px-1.5 py-1 text-left text-caption font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
              >
                <span className="flex min-w-0 items-center gap-1.5 truncate">
                  {!channelSummary ? (
                    <RouteIcon className="size-3.5 shrink-0 text-ink-3" />
                  ) : activeChannel?.mode === 'provider' ? (
                    <KeyIcon className="size-3 shrink-0 text-ink-3" />
                  ) : (
                    <UsersIcon className="size-3 shrink-0 text-ink-3" />
                  )}
                  <span className="truncate">{channelSummary ?? t('model.channel.label')}</span>
                </span>
                <ChevronDownIcon
                  className={cn('size-3 shrink-0 text-ink-3 transition-transform duration-150', channelExpanded && 'rotate-180')}
                />
              </button>

              {channelExpanded ? (
                <ScrollArea className="mt-1 max-h-[min(9rem,24dvh)] border-t border-line/70 pt-1" data-testid="model-channel-scroll">
                  <div className="flex flex-col gap-0.5 pr-1" data-testid="model-channel-options">
                  {backendAccounts.length > 0 ? (
                    <>
                      <div className="px-1.5 pt-0.5 text-micro font-medium text-ink-3">
                        {t('model.channel.officialGroup')}
                      </div>
                      {backendAccounts.map((acc) => {
                        const isDisabled = acc.disabled === true;
                        const isExpired = !isDisabled && acc.status === 'expired';
                        const isUnauth = !isDisabled && acc.status === 'unauthenticated';
                        const isCur =
                          (activeChannel?.mode ?? 'official') === 'official' &&
                          (activeChannel?.mode === 'official' ? (activeChannel.accountId ?? `system:${activeBackend.id}`) : `system:${activeBackend.id}`) === acc.id;
                        return (
                          <div
                            key={acc.id}
                            className={cn(
                              'group/channel flex w-full items-center gap-0.5 rounded-chip transition-colors',
                              isDisabled ? 'opacity-60' : 'hover:bg-hover',
                            )}
                          >
                            <button
                              type="button"
                              disabled={isDisabled}
                              data-testid={`quick-channel-official-${acc.id}`}
                              onClick={() => {
                                if (isDisabled) return;
                                postToHost({
                                  type: 'setBackendChannel',
                                  payload: {
                                    backendId: activeBackend.id,
                                    mode: 'official',
                                    accountId: acc.id,
                                    scope: 'session',
                                    ...(session.id ? { sessionId: session.id } : {}),
                                    ...(tabs.active ? { tabKey: tabs.active } : {}),
                                  },
                                });
                                close();
                              }}
                              className={cn(
                                'flex min-w-0 flex-1 items-center gap-1.5 rounded-chip px-1.5 py-1 text-left text-body-sm disabled:cursor-not-allowed',
                                isCur ? 'font-medium text-ink' : 'text-ink-2',
                              )}
                            >
                              <span
                                data-testid={`quick-channel-official-dot-${acc.id}`}
                                className={cn(
                                  'size-1.5 shrink-0 rounded-full',
                                  isCur ? 'bg-green' : isExpired ? 'bg-orange' : 'bg-ink-3/45',
                                )}
                              />
                              <span className="min-w-0 flex-1 truncate">{acc.label}</span>
                              {isDisabled ? (
                                <span
                                  data-testid={`quick-channel-official-status-${acc.id}`}
                                  className="shrink-0 rounded-md bg-orange-tint px-1.5 py-0.5 text-micro font-medium text-orange"
                                >
                                  {t('settings.accounts.disabledBadge')}
                                </span>
                              ) : isExpired ? (
                                <span
                                  data-testid={`quick-channel-official-status-${acc.id}`}
                                  className="shrink-0 rounded-md bg-orange-tint px-1.5 py-0.5 text-micro font-medium text-orange"
                                >
                                  {t('settings.accounts.status.expired')}
                                </span>
                              ) : isUnauth ? (
                                <span
                                  data-testid={`quick-channel-official-status-${acc.id}`}
                                  className="shrink-0 rounded-md bg-field px-1.5 py-0.5 text-micro text-ink-3"
                                >
                                  {t('settings.accounts.status.unauthenticated')}
                                </span>
                              ) : null}
                            </button>
                            <div className="flex shrink-0 items-center pr-0.5 opacity-0 transition-opacity duration-100 group-focus-within/channel:opacity-100 group-hover/channel:opacity-100">
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                data-testid={`quick-channel-official-manage-${acc.id}`}
                                aria-label={t('model.channel.manageAccounts')}
                                title={t('model.channel.manageAccounts')}
                                className="text-ink-3 hover:bg-hover-2 hover:text-ink"
                                onClick={() => {
                                  close();
                                  openSettingsPage('accounts');
                                }}
                              >
                                <SettingsIcon className="size-3" />
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </>
                  ) : null}

                  {compatibleProviders.length > 0 ? (
                    <>
                      <div className="px-1.5 pt-1 text-micro font-medium text-ink-3">
                        {t('model.channel.providerGroup')}
                      </div>
                      {compatibleProviders.map((p) => {
                        const isCur = activeChannel?.mode === 'provider' && activeChannel.providerId === p.id;
                        return (
                          <div
                            key={p.id}
                            className="group/channel flex w-full items-center gap-0.5 rounded-chip transition-colors hover:bg-hover"
                          >
                            <button
                              type="button"
                              data-testid={`quick-channel-provider-${p.id}`}
                              onClick={() => {
                                postToHost({
                                  type: 'setBackendChannel',
                                  payload: {
                                    backendId: activeBackend.id,
                                    mode: 'provider',
                                    providerId: p.id,
                                    scope: 'session',
                                    ...(session.id ? { sessionId: session.id } : {}),
                                    ...(tabs.active ? { tabKey: tabs.active } : {}),
                                  },
                                });
                                close();
                              }}
                              className={cn(
                                'flex min-w-0 flex-1 items-center gap-1.5 rounded-chip px-1.5 py-1 text-left text-body-sm',
                                isCur ? 'font-medium text-ink' : 'text-ink-2',
                              )}
                            >
                              <span
                                data-testid={`quick-channel-provider-dot-${p.id}`}
                                className={cn(
                                  'size-1.5 shrink-0 rounded-full',
                                  isCur ? 'bg-green' : 'bg-ink-3/45',
                                )}
                              />
                              <span className="min-w-0 flex-1 truncate">{p.name}</span>
                            </button>
                            <div className="flex shrink-0 items-center pr-0.5 opacity-0 transition-opacity duration-100 group-focus-within/channel:opacity-100 group-hover/channel:opacity-100">
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                data-testid={`quick-channel-provider-manage-${p.id}`}
                                aria-label={t('model.channel.manageProviders')}
                                title={t('model.channel.manageProviders')}
                                className="text-ink-3 hover:bg-hover-2 hover:text-ink"
                                onClick={() => {
                                  close();
                                  openSettingsPage('providers');
                                }}
                              >
                                <SettingsIcon className="size-3" />
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </>
                  ) : null}
                  </div>
                </ScrollArea>
              ) : null}
            </div>
          ) : null}
          <ScrollArea className="min-h-0 flex-1 max-h-[min(22rem,52dvh)]" data-testid="model-list-scroll">
            <div role="menu" className="model-menu__level p-1.5" data-testid="model-list">
              <GlideMenu className="flex flex-col gap-0.5" highlightClassName="inset-x-0 rounded-lg bg-hover/85">
                {groups.map((group, groupIdx) => (
                  <div key={group} className="model-menu__group">
                    {groups.length > 1 ? (
                      <div
                        className={cn(
                          'menu-heading pointer-events-none relative z-10 px-2.5 pb-1 text-micro font-medium tracking-wider uppercase text-ink-4 select-none',
                          groupIdx === 0 ? 'pt-1' : 'mt-1.5 border-t border-line/50 pt-2',
                        )}
                      >
                        {group}
                      </div>
                    ) : null}
                  {options
                    .filter((o) => o.group === group)
                    .map((o) => {
                      const active = isCurrent(o);
                      const nextEffort =
                        (current?.reasoningEffort && o.efforts.some((e) => e.id === current.reasoningEffort)
                          ? current.reasoningEffort
                          : undefined) ??
                        o.defaultEffort ??
                        o.efforts[0]?.id;
                      const rate = formatMultiplier(o.multiplier);
                      const routingGroup = o.provider === 'group' ? routingGroupByModel.get(o.model) : undefined;
                      const groupMeta =
                        o.provider === 'group'
                          ? routingGroup
                            ? `${o.model} · ${t(`settings.routing.strategy.${routingGroup.strategy}` as MessageKey)}`
                            : o.model
                          : undefined;
                      return (
                        <ModelItem
                          key={keyOf(o)}
                          active={active}
                          icon={
                            o.provider === 'group' ? (
                              <RouteIcon className="size-3.5 shrink-0 text-brand" data-testid={`model-group-icon-${o.model}`} />
                            ) : (
                              <ModelVendorLogo provider={o.provider} model={o.model} name={o.name} group={o.group} className="size-3.5 shrink-0" />
                            )
                          }
                          {...(o.description ? { title: o.description } : {})}
                          {...(rate ? { rate } : {})}
                          {...(groupMeta ? { groupMeta } : {})}
                          onSelect={() => select(o, nextEffort, o.efforts.length <= 1)}
                        >
                          {o.name}
                        </ModelItem>
                      );
                    })}
                </div>
              ))}
            </GlideMenu>
            </div>
          </ScrollArea>

          {showEfforts && option ? (
            <EffortSlider
              option={option}
              currentEffortId={current?.reasoningEffort ?? option.defaultEffort ?? option.efforts[0]!.id}
              onSelectEffort={(effortId) => select(option, effortId, false)}
            />
          ) : null}
        </PopoverContent>
      </Popover>
    </div>
  );
}

export type EffortTier = 'off' | 'low' | 'medium' | 'high' | 'max';

/** 将不同底层的思考等级 ID 映射到 5 档语义视觉层级（颜色、图标与动效独立区分）。 */
export function resolveEffortTier(id: string, index: number, total: number): EffortTier {
  const normalized = id.trim().toLowerCase();
  if (/^(?:off|none|disabled|0)$/u.test(normalized)) return 'off';
  if (/^(?:minimal|min|low|fast|light)$/u.test(normalized)) return 'low';
  if (/^(?:medium|med|balanced|normal|standard|default)$/u.test(normalized)) return 'medium';
  if (/^(?:high|deep|heavy|extended)$/u.test(normalized)) return 'high';
  if (/^(?:xhigh|max|ultra|extreme|full)$/u.test(normalized)) return 'max';
  if (total <= 1) return 'medium';
  const ratio = index / (total - 1);
  if (ratio <= 0.05) return total >= 4 ? 'off' : 'low';
  if (ratio < 0.38) return 'low';
  if (ratio < 0.68) return 'medium';
  if (ratio < 0.92 || total <= 3) return 'high';
  return 'max';
}

const SLIDER_THUMB_PAD_PX = 8;

function EffortSlider({
  option,
  currentEffortId,
  onSelectEffort,
}: {
  option: ModelOption;
  currentEffortId: string;
  onSelectEffort: (effortId: string) => void;
}) {
  const t = useT();
  const trackRef = useRef<HTMLDivElement>(null);
  const cleanupDragRef = useRef<(() => void) | undefined>(undefined);
  /** 无极拖动连续比例（0..1）；松手后清空并平滑磁吸回目标档位。 */
  const [dragRatio, setDragRatio] = useState<number | undefined>();
  const efforts = option.efforts;
  const resolvedIndex = Math.max(
    0,
    efforts.findIndex((e) => e.id === currentEffortId),
  );
  const maxIdx = Math.max(1, efforts.length - 1);
  const isDragging = dragRatio !== undefined;
  const ratio = dragRatio ?? resolvedIndex / maxIdx;
  const displayIndex = dragRatio !== undefined ? Math.round(dragRatio * maxIdx) : resolvedIndex;
  const displayEffort = efforts[displayIndex] ?? efforts[0]!;
  const activeTier = resolveEffortTier(displayEffort.id, displayIndex, efforts.length);
  const thumbLeft = `calc(${SLIDER_THUMB_PAD_PX}px + (100% - ${SLIDER_THUMB_PAD_PX * 2}px) * ${ratio})`;
  const fillWidth = ratio <= 0 ? '0%' : ratio >= 1 ? '100%' : thumbLeft;

  useEffect(() => {
    setDragRatio(undefined);
  }, [option.provider, option.model, currentEffortId]);

  useEffect(() => () => {
    cleanupDragRef.current?.();
  }, []);

  const ratioForClientX = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!Number.isFinite(clientX) || !rect || rect.width <= SLIDER_THUMB_PAD_PX * 2) return resolvedIndex / maxIdx;
    return Math.min(1, Math.max(0, (clientX - rect.left - SLIDER_THUMB_PAD_PX) / (rect.width - SLIDER_THUMB_PAD_PX * 2)));
  };

  const onTrackPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (typeof event.button === 'number' && event.button !== 0) return;
    const track = trackRef.current;
    if (!track) return;
    event.preventDefault();
    const initialRatio = ratioForClientX(event.clientX);
    let latestRatio = initialRatio;
    setDragRatio(initialRatio);

    if (typeof track.setPointerCapture === 'function') {
      try {
        track.setPointerCapture(event.pointerId);
      } catch {
        // 忽略测试环境或不支持指针捕获时的异常
      }
    }

    cleanupDragRef.current?.();

    const onMove = (moveEvent: globalThis.PointerEvent) => {
      latestRatio = ratioForClientX(moveEvent.clientX);
      setDragRatio(latestRatio);
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      if (cleanupDragRef.current === cleanup) cleanupDragRef.current = undefined;
    };

    const onEnd = () => {
      cleanup();
      const snappedIndex = Math.round(latestRatio * maxIdx);
      setDragRatio(undefined);
      const picked = efforts[snappedIndex];
      if (picked && picked.id !== currentEffortId) {
        onSelectEffort(picked.id);
      }
    };

    cleanupDragRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  };

  const onTrackKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    let nextIndex: number | undefined;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      nextIndex = Math.max(0, resolvedIndex - 1);
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      nextIndex = Math.min(maxIdx, resolvedIndex + 1);
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = maxIdx;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const picked = efforts[nextIndex];
    if (picked && picked.id !== currentEffortId) {
      onSelectEffort(picked.id);
    }
  };

  return (
    <div
      role="group"
      aria-label={t('model.effort')}
      className={cn(
        'model-menu__efforts effort-slider shrink-0 border-t border-line px-3 pt-2.5 pb-2.5',
        `effort-tier--${activeTier}`,
      )}
      data-testid="effort-menu"
      data-effort-tier={activeTier}
      data-dragging={isDragging ? 'true' : 'false'}
    >
      <div className="flex items-center justify-between px-0.5">
        <span className="text-caption font-medium text-ink-3">{t('model.effort')}</span>
      </div>

      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label={t('model.effort')}
        aria-valuemin={0}
        aria-valuemax={maxIdx}
        aria-valuenow={displayIndex}
        aria-valuetext={displayEffort.name}
        data-testid="effort-slider-track"
        onPointerDown={onTrackPointerDown}
        onKeyDown={onTrackKeyDown}
        className="relative mt-2.5 flex h-6 w-full cursor-grab items-center select-none touch-none active:cursor-grabbing"
      >
        <div className="relative h-2 w-full overflow-hidden rounded-full bg-field shadow-inset-field">
          <div
            aria-hidden="true"
            data-testid="effort-slider-fill"
            className="effort-slider__fill pointer-events-none relative h-full overflow-hidden rounded-full"
            style={{ width: fillWidth }}
          />
        </div>

        {/* 刻度锚点：拖拽时仅作视觉参考，不阻断无极滑行 */}
        {efforts.map((e, i) => {
          const stopRatio = i / maxIdx;
          const passed = stopRatio <= ratio + 0.001;
          const isNearest = i === displayIndex;
          const left = `calc(${SLIDER_THUMB_PAD_PX}px + (100% - ${SLIDER_THUMB_PAD_PX * 2}px) * ${stopRatio})`;
          return (
            <span
              key={e.id}
              aria-hidden="true"
              style={{ left }}
              className={cn(
                'pointer-events-none absolute top-1/2 z-[1] -translate-x-1/2 -translate-y-1/2 rounded-full transition-[opacity,transform,background-color] duration-150',
                isNearest
                  ? 'size-0 opacity-0'
                  : passed
                    ? 'size-1 bg-brand-foreground/85'
                    : 'size-1 bg-ink-3/45',
              )}
            />
          );
        })}

        {/* 独立无极滑块手柄 + 分档动态光晕 */}
        <span
          aria-hidden="true"
          data-testid="effort-slider-thumb"
          style={{ left: thumbLeft }}
          className="effort-slider__thumb-wrap pointer-events-none absolute top-1/2 z-10 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center"
        >
          {activeTier !== 'off' ? (
            <span className="effort-slider__thumb-halo absolute inset-0.5 rounded-full" />
          ) : null}
          <span className="effort-slider__thumb relative z-10 flex size-4 items-center justify-center rounded-full">
            <span
              className="size-1.5 rounded-full transition-colors duration-150"
              style={{ backgroundColor: 'var(--effort-color)' }}
            />
          </span>
        </span>
      </div>

      <div role="menu" className="mt-1.5 grid gap-1" style={{ gridTemplateColumns: `repeat(${efforts.length}, minmax(0, 1fr))` }}>
        {efforts.map((e, i) => {
          const active = e.id === displayEffort.id;
          const itemTier = resolveEffortTier(e.id, i, efforts.length);
          return (
            <button
              key={e.id}
              type="button"
              role="menuitemradio"
              aria-checked={active}
              onClick={() => onSelectEffort(e.id)}
              title={e.id === option.defaultEffort ? `${e.name} (${t('model.defaultEffort')})` : e.name}
              className={cn(
                'model-effort-option flex h-6 min-w-0 items-center justify-center rounded-chip px-1 text-caption transition-colors duration-150',
                `effort-tier--${itemTier}`,
                active
                  ? 'menu-item--active effort-slider__option--active font-medium'
                  : 'text-ink-3 hover:bg-hover hover:text-ink',
              )}
            >
              <span className="menu-item__label truncate" data-testid={active ? 'effort-active-label' : undefined}>
                {e.name}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ModelItem({
  active,
  icon,
  rate,
  groupMeta,
  title,
  onSelect,
  children,
}: {
  active: boolean;
  icon?: ReactNode;
  rate?: string;
  groupMeta?: string;
  title?: string;
  onSelect: () => void;
  children: string;
}) {
  const t = useT();
  return (
    <button
      type="button"
      data-menu-row
      role="menuitemradio"
      aria-checked={active}
      className={cn(
        'menu-item model-item relative z-10 flex h-ctl-sm w-full items-center gap-2 rounded-lg px-2.5 text-left text-body-sm leading-4 transition-colors duration-100',
        active
          ? 'menu-item--active bg-field/80 font-medium text-ink group-data-[gliding=true]/glide-menu:bg-transparent'
          : 'text-ink-2 hover:text-ink',
      )}
      onClick={onSelect}
      title={title ?? children}
    >
      {icon ? <span className="model-item__vendor inline-flex shrink-0 items-center">{icon}</span> : null}
      <span className="menu-item__label min-w-0 flex-1 truncate leading-4">{children}</span>
      {groupMeta ? (
        <span
          className={cn('ml-1 max-w-36 shrink-0 truncate font-mono text-micro leading-4', active ? 'text-ink-2' : 'text-ink-4')}
          data-testid="model-group-meta"
        >
          {groupMeta}
        </span>
      ) : null}
      {rate ? (
        <span
          className={cn('menu-item__rate ml-1 shrink-0 font-mono text-micro leading-4 tabular-nums', active ? 'text-ink-2' : 'text-ink-4')}
          title={t('model.rate')}
          data-testid="model-rate"
        >
          {rate}
        </span>
      ) : null}
      <span className="model-item__check inline-flex w-3.5 shrink-0 items-center justify-center text-ink">
        {active ? <CheckIcon className="size-3.5" strokeWidth={2} /> : null}
      </span>
    </button>
  );
}
