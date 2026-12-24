/**
 * 设置 -> Agent -> 服务商 -> 路由组：命名路由组（虚拟模型 group/<id>）拓扑与管理视图。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ProviderView,
  RoutingDecisionTrace,
  RoutingGroupMemberRuntime,
  RoutingGroupView,
  RoutingStrategy,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useT, type MessageKey } from '../../../i18n.ts';
import { copyTextToClipboard } from '../../../lib/clipboard.ts';
import { cn } from '../../../lib/utils.ts';
import { useView } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { ValuePill } from '../../beautifului/index.ts';
import {
  CheckIcon,
  CopyIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RouteIcon,
  SpinnerIcon,
  TrashIcon,
} from '../../icons.tsx';
import { ProviderVendorIcon } from './ProviderVendorIcon.tsx';
import { RoutingGroupEditorDialog } from './RoutingGroupEditorDialog.tsx';

const EMPTY_GROUPS: readonly RoutingGroupView[] = [];
const EMPTY_DECISIONS: readonly RoutingDecisionTrace[] = [];
const INLINE_STRATEGIES: readonly RoutingStrategy[] = ['smart', 'order', 'rotate', 'usage', 'pace'];

let testRequestSeq = 1;

export function RoutingGroupsSection() {
  const t = useT();
  const routingGroups = useView((s) => s.providers.routingGroups ?? EMPTY_GROUPS);
  const recentDecisions = useView((s) => s.providers.recentRoutingDecisions ?? EMPTY_DECISIONS);
  const providers = useView((s) => s.providers.items);
  const protocolGatewayOrigin = useView((s) => s.providers.protocolGatewayOrigin);
  const routingGroupTestResult = useView((s) => s.routingGroupTestResult);

  const [selectedGroupId, setSelectedGroupId] = useState<string | undefined>(undefined);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<RoutingGroupView | undefined>(undefined);
  const [copiedId, setCopiedId] = useState<string | undefined>(undefined);
  const [pendingTest, setPendingTest] = useState<{ readonly requestId: number; readonly groupId: string } | undefined>(
    undefined,
  );
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!pendingTest || !routingGroupTestResult) return;
    if (routingGroupTestResult.requestId === pendingTest.requestId) {
      setPendingTest(undefined);
    }
  }, [pendingTest, routingGroupTestResult]);

  const activeGroup = useMemo(() => {
    if (routingGroups.length === 0) return undefined;
    if (selectedGroupId) {
      const matched = routingGroups.find((g) => g.id === selectedGroupId);
      if (matched) return matched;
    }
    return routingGroups[0];
  }, [routingGroups, selectedGroupId]);

  const providersById = useMemo(() => {
    const map = new Map<string, ProviderView>();
    for (const p of providers) map.set(p.id, p);
    return map;
  }, [providers]);

  const activeTestResult = useMemo(() => {
    if (!activeGroup || !routingGroupTestResult) return undefined;
    if (routingGroupTestResult.groupId !== activeGroup.id) return undefined;
    return routingGroupTestResult;
  }, [activeGroup, routingGroupTestResult]);

  const activeLastDecision = useMemo<RoutingDecisionTrace | undefined>(() => {
    if (!activeGroup) return undefined;
    const liveDecision =
      activeGroup.lastDecision ?? recentDecisions.find((d) => d.groupId === activeGroup.id);
    const testDecision = activeTestResult?.ok ? activeTestResult.decision : undefined;
    if (testDecision && liveDecision) {
      return testDecision.timestamp >= liveDecision.timestamp ? testDecision : liveDecision;
    }
    return testDecision ?? liveDecision;
  }, [activeGroup, activeTestResult, recentDecisions]);

  const { memberStatsById, memberStatsByPair } = useMemo(() => {
    const byId = new Map<string, RoutingGroupMemberRuntime>();
    const byPair = new Map<string, RoutingGroupMemberRuntime>();
    for (const stat of activeGroup?.memberStats ?? []) {
      byId.set(stat.memberId, stat);
      byPair.set(`${stat.providerId}\0${stat.model}`, stat);
    }
    return { memberStatsById: byId, memberStatsByPair: byPair };
  }, [activeGroup]);

  const openCreate = () => {
    setEditingGroup(undefined);
    setEditorOpen(true);
  };

  const openEdit = (group: RoutingGroupView) => {
    setEditingGroup(group);
    setEditorOpen(true);
  };

  const deleteGroup = (id: string) => {
    postToHost({ type: 'deleteRoutingGroup', payload: { id } });
  };

  const changeGroupStrategy = (group: RoutingGroupView, nextStrategy: RoutingStrategy) => {
    if (group.strategy === nextStrategy) return;
    postToHost({
      type: 'upsertRoutingGroup',
      payload: {
        id: group.id,
        name: group.name,
        strategy: nextStrategy,
        cacheSticky: group.cacheSticky !== false,
        ...(group.description ? { description: group.description } : {}),
        members: group.members.map((m) => ({
          id: m.id,
          providerId: m.providerId,
          model: m.model,
          ...(m.weight !== undefined ? { weight: m.weight } : {}),
          ...(m.disabled ? { disabled: true } : {}),
        })),
      },
    });
  };

  const testGroup = (id: string) => {
    setSelectedGroupId(id);
    const requestId = testRequestSeq++;
    setPendingTest({ requestId, groupId: id });
    postToHost({
      type: 'testRoutingGroup',
      payload: { requestId, id },
    });
  };

  const handleCopyVirtualId = (virtualModelId: string) => {
    void copyTextToClipboard(virtualModelId).then((ok) => {
      if (!ok) return;
      setCopiedId(virtualModelId);
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedId(undefined);
        copyTimerRef.current = undefined;
      }, 1_500);
    });
  };

  const isTestingActive = Boolean(activeGroup && pendingTest?.groupId === activeGroup.id);
  const now = Date.now();

  return (
    <div className="flex flex-col gap-5" data-testid="settings-routing-groups">
      {/* 顶部标题与主创建入口 */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="m-0 text-body font-semibold tracking-tight text-ink">
            {t('settings.routing.title')}
          </h3>
          <p className="m-0 text-caption leading-5 text-ink-3">
            {t('settings.routing.desc')}
          </p>
        </div>
        <Button
          type="button"
          variant="default"
          size="sm"
          className="shrink-0"
          data-testid="routing-group-create-btn"
          onClick={openCreate}
        >
          <PlusIcon className="size-3.5" />
          <span>{t('settings.routing.create')}</span>
        </Button>
      </div>

      {routingGroups.length === 0 ? (
        /* 空态卡片（macOS 无外框浅底圆角容器） */
        <div
          data-testid="routing-groups-empty"
          className="flex flex-col items-center justify-center gap-3 rounded-2xl bg-field/55 px-6 py-10 text-center dark:bg-surface/65"
        >
          <span
            aria-hidden="true"
            className="flex size-10 items-center justify-center rounded-xl bg-accent-tint/70 text-brand ring-1 ring-inset ring-brand/25"
          >
            <RouteIcon className="size-5" />
          </span>
          <div className="flex max-w-md flex-col gap-1">
            <h4 className="m-0 text-body-sm font-semibold text-ink">
              {t('settings.routing.emptyTitle')}
            </h4>
            <p className="m-0 text-caption leading-5 text-ink-3">
              {t('settings.routing.emptyDesc')}
            </p>
          </div>
          <Button
            type="button"
            variant="default"
            size="sm"
            data-testid="routing-groups-empty-cta"
            onClick={openCreate}
          >
            <PlusIcon className="size-3.5" />
            <span>{t('settings.routing.create')}</span>
          </Button>
        </div>
      ) : (
        <>
          {/* 实时路由拓扑与决策卡片 */}
          {activeGroup ? (
            <Card
              data-testid="routing-topology-card"
              className="gap-0 overflow-hidden rounded-2xl border-0 bg-field/55 p-4 shadow-none dark:bg-surface/65"
            >
              {/* 拓扑头部：多组切换胶囊 + 虚拟模型 ID 复制 + 测试路由 */}
              <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line/55 pb-3.5">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="truncate text-body font-semibold text-ink" data-testid="routing-active-name">
                    {activeGroup.name}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-md bg-field/85 py-0.5 pr-1 pl-2 font-mono text-caption text-ink-2 ring-1 ring-inset ring-line/60 dark:bg-page/60">
                    <span className="truncate" data-testid="routing-active-virtual-id">
                      {activeGroup.virtualModelId}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      data-testid="routing-copy-id-btn"
                      aria-label={t('settings.routing.copyId')}
                      title={
                        copiedId === activeGroup.virtualModelId
                          ? t('settings.routing.copiedId')
                          : t('settings.routing.copyId')
                      }
                      onClick={() => handleCopyVirtualId(activeGroup.virtualModelId)}
                    >
                      {copiedId === activeGroup.virtualModelId ? (
                        <CheckIcon className="size-3 text-green" />
                      ) : (
                        <CopyIcon className="size-3 text-ink-3" />
                      )}
                    </Button>
                  </span>

                  {routingGroups.length > 1 ? (
                    <div className="flex flex-wrap items-center gap-1" data-testid="routing-group-selector-pills">
                      {routingGroups.map((g) => {
                        const selected = g.id === activeGroup.id;
                        return (
                          <Button
                            key={g.id}
                            type="button"
                            variant={selected ? 'secondary' : 'ghost'}
                            size="xs"
                            aria-pressed={selected}
                            data-testid={`routing-pill-${g.id}`}
                            className={cn(
                              'rounded-full px-2.5',
                              selected
                                ? 'bg-accent-tint text-accent-ink hover:bg-accent-tint hover:text-accent-ink'
                                : 'text-ink-3 hover:text-ink',
                            )}
                            onClick={() => setSelectedGroupId(g.id)}
                          >
                            <span className="max-w-28 truncate">{g.name}</span>
                          </Button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {activeTestResult ? (
                    activeTestResult.ok && activeTestResult.decision ? (
                      <ValuePill tone="green" data-testid="routing-test-result-pill">
                        <CheckIcon className="size-3 shrink-0" />
                        <span className="max-w-60 truncate">
                          {t(
                            'settings.routing.testOk',
                            activeTestResult.decision.selectedProviderName ??
                              providersById.get(activeTestResult.decision.selectedProviderId)?.name ??
                              activeTestResult.decision.selectedProviderId,
                            activeTestResult.decision.selectedModel,
                            activeTestResult.decision.reason,
                          )}
                        </span>
                      </ValuePill>
                    ) : activeTestResult.error ? (
                      <ValuePill tone="red" data-testid="routing-test-result-pill">
                        <span className="max-w-60 truncate">{activeTestResult.error}</span>
                      </ValuePill>
                    ) : null
                  ) : null}

                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={isTestingActive}
                    data-testid="routing-test-btn"
                    onClick={() => testGroup(activeGroup.id)}
                  >
                    {isTestingActive ? (
                      <SpinnerIcon className="size-3" />
                    ) : (
                      <PlayIcon className="size-3" />
                    )}
                    <span>
                      {isTestingActive ? t('settings.routing.testing') : t('settings.routing.testRoute')}
                    </span>
                  </Button>
                </div>
              </div>

              {/* 三列响应式路由拓扑：虚拟模型入口 | 路由引擎与决策轨迹 | 上游成员池 */}
              <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)_minmax(0,1.35fr)]">
                {/* Col 1: 虚拟模型入口 */}
                <div className="flex min-w-0 flex-col gap-2">
                  <span className="text-micro font-medium tracking-wide text-ink-3 uppercase">
                    {t('settings.routing.colAgents')}
                  </span>
                  <div className="flex flex-1 flex-col justify-between gap-3 rounded-xl border border-line/70 bg-canvas/75 p-3 dark:bg-page/50">
                    <div className="flex min-w-0 flex-col gap-2">
                      <div className="flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-accent-tint/75 text-brand ring-1 ring-inset ring-brand/25"
                        >
                          <RouteIcon className="size-4" />
                        </span>
                        <div className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-body-sm font-semibold text-ink">
                            {activeGroup.name}
                          </span>
                          <span className="truncate font-mono text-micro text-ink-3">
                            {activeGroup.virtualModelId}
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <ValuePill tone="accent">
                          {t(`settings.routing.strategy.${activeGroup.strategy}` as MessageKey)}
                        </ValuePill>
                        <ValuePill tone="neutral">
                          {t('settings.routing.memberCount', activeGroup.members.length)}
                        </ValuePill>
                      </div>

                      {activeGroup.description ? (
                        <p className="m-0 text-caption leading-4 text-ink-3">
                          {activeGroup.description}
                        </p>
                      ) : null}
                    </div>

                    <div className="flex items-center justify-between gap-2 border-t border-line/50 pt-2">
                      <span className="truncate font-mono text-micro text-ink-3">
                        {activeGroup.virtualModelId}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="shrink-0 text-ink-2 hover:text-ink"
                        onClick={() => handleCopyVirtualId(activeGroup.virtualModelId)}
                      >
                        {copiedId === activeGroup.virtualModelId ? (
                          <CheckIcon className="size-3 text-green" />
                        ) : (
                          <CopyIcon className="size-3" />
                        )}
                        <span>
                          {copiedId === activeGroup.virtualModelId
                            ? t('settings.routing.copiedId')
                            : t('settings.routing.copyId')}
                        </span>
                      </Button>
                    </div>
                  </div>
                </div>

                {/* Col 2: 路由引擎 + 最近决策轨迹 */}
                <div className="flex min-w-0 flex-col gap-2">
                  <span className="text-micro font-medium tracking-wide text-ink-3 uppercase">
                    {t('settings.routing.colEngine')}
                  </span>
                  <div className="flex flex-1 flex-col justify-between gap-3 rounded-xl border border-line-strong/75 bg-surface p-3 shadow-xs dark:bg-surface/90">
                    <div className="flex min-w-0 flex-col gap-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-body-sm font-semibold text-ink">
                          <RouteIcon className="size-3.5 shrink-0 text-brand" />
                          <span>{t(`settings.routing.strategy.${activeGroup.strategy}` as MessageKey)}</span>
                        </span>
                        <ValuePill
                          tone={activeGroup.cacheSticky !== false ? 'green' : 'neutral'}
                          data-testid="routing-cache-sticky-pill"
                        >
                          {activeGroup.cacheSticky !== false
                            ? t('settings.routing.cacheStickyOn')
                            : t('settings.routing.cacheStickyOff')}
                        </ValuePill>
                      </div>

                      <p className="m-0 text-caption leading-4 text-ink-3">
                        {t(`settings.routing.strategyDesc.${activeGroup.strategy}` as MessageKey)}
                      </p>

                      {protocolGatewayOrigin ? (
                        <span className="truncate font-mono text-micro text-ink-3 tabular-nums">
                          {protocolGatewayOrigin}
                        </span>
                      ) : null}
                    </div>

                    <div
                      data-testid="routing-last-decision"
                      className="flex min-w-0 flex-col gap-1.5 border-t border-line/55 pt-2.5"
                    >
                      <span className="text-micro font-medium text-ink-3">
                        {t('settings.routing.lastDecision')}
                      </span>
                      {activeLastDecision ? (
                        <div className="flex min-w-0 flex-col gap-1">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="truncate text-caption font-semibold text-ink">
                              {activeLastDecision.selectedProviderName ??
                                providersById.get(activeLastDecision.selectedProviderId)?.name ??
                                activeLastDecision.selectedProviderId}
                            </span>
                            <span className="text-ink-3">/</span>
                            <span className="truncate font-mono text-caption text-ink-2">
                              {activeLastDecision.selectedModel}
                            </span>
                            {activeLastDecision.latencyMs !== undefined ? (
                              <ValuePill tone="neutral" className="font-mono text-micro tabular-nums">
                                {t('settings.routing.memberLatency', activeLastDecision.latencyMs)}
                              </ValuePill>
                            ) : null}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 text-micro text-ink-3">
                            <span className="break-words">{activeLastDecision.reason}</span>
                            {activeLastDecision.cacheStickyHit ? (
                              <ValuePill tone="green" className="text-micro">
                                {t('settings.routing.cacheStickyOn')}
                              </ValuePill>
                            ) : null}
                          </div>
                        </div>
                      ) : (
                        <span className="text-caption leading-4 text-ink-3">
                          {t('settings.routing.noDecision')}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Col 3: 上游成员池 */}
                <div className="flex min-w-0 flex-col gap-2">
                  <span className="text-micro font-medium tracking-wide text-ink-3 uppercase">
                    {t('settings.routing.colMembers')}
                  </span>
                  <div className="flex flex-col gap-2" data-testid="routing-topology-members">
                    {activeGroup.members.map((member) => {
                      const provider = providersById.get(member.providerId);
                      const stat =
                        memberStatsById.get(member.id) ??
                        memberStatsByPair.get(`${member.providerId}\0${member.model}`);
                      const isDisabled = member.disabled === true;
                      const isCooling =
                        !isDisabled &&
                        Boolean(
                          stat &&
                            (!stat.healthy ||
                              (stat.cooldownUntil !== undefined && stat.cooldownUntil > now)),
                        );
                      const isActiveMatch = Boolean(
                        !isDisabled &&
                          (stat?.active ||
                            (activeLastDecision &&
                              activeLastDecision.selectedProviderId === member.providerId &&
                              activeLastDecision.selectedModel === member.model)),
                      );
                      const dotClass = isDisabled
                        ? 'bg-ink-3'
                        : isCooling
                          ? 'bg-orange'
                          : 'bg-green';
                      const statusText = isDisabled
                        ? t('settings.routing.memberDisabled')
                        : isCooling
                          ? t('settings.routing.memberCooling')
                          : t('settings.routing.memberHealthy');
                      const statusColor = isDisabled
                        ? 'text-ink-3'
                        : isCooling
                          ? 'text-orange'
                          : 'text-green';

                      return (
                        <div
                          key={member.id}
                          data-testid={`routing-topology-member-${member.id}`}
                          data-active={isActiveMatch ? 'true' : 'false'}
                          className={cn(
                            'flex min-w-0 items-center justify-between gap-2.5 rounded-xl border px-3 py-2 transition-colors',
                            isActiveMatch
                              ? 'border-brand bg-accent-tint/25 ring-1 ring-inset ring-brand/25 dark:bg-accent-tint/15'
                              : 'border-line/70 bg-canvas/75 dark:bg-page/50',
                            isDisabled && 'opacity-60',
                          )}
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <span
                              aria-hidden="true"
                              className={cn('size-2 shrink-0 rounded-full', dotClass)}
                            />
                            <ProviderVendorIcon
                              presetId={provider?.presetId}
                              name={provider?.name ?? member.providerId}
                              defaultModel={member.model}
                              size="xs"
                            />
                            <div className="flex min-w-0 flex-1 flex-col">
                              <span className="truncate text-caption leading-4 font-semibold text-ink">
                                {provider?.name ?? member.providerId}
                              </span>
                              <span className="truncate font-mono text-micro leading-4 text-ink-3">
                                {member.model}
                              </span>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-2 text-micro tabular-nums">
                            {stat?.latencyMs !== undefined ? (
                              <span className="font-mono text-ink-3">
                                {t('settings.routing.memberLatency', stat.latencyMs)}
                              </span>
                            ) : null}
                            {stat?.recentRequests !== undefined ? (
                              <span className="font-mono text-ink-3">
                                {t('settings.routing.memberRequests', stat.recentRequests)}
                              </span>
                            ) : null}
                            <span className={cn('font-medium', statusColor)}>{statusText}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </Card>
          ) : null}

          {/* 已保存路由组列表卡片（macOS 无外框浅底圆角容器 + 极细分割线） */}
          <div
            data-testid="routing-groups-list"
            className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 dark:bg-surface/65"
          >
            {routingGroups.map((group) => {
              const selected = activeGroup?.id === group.id;
              const previewMembers = group.members.slice(0, 3);
              const memberChainText = group.members
                .map((m) => {
                  const pName = providersById.get(m.providerId)?.name ?? m.providerId;
                  return `${pName} · ${m.model}`;
                })
                .join(' → ');

              return (
                <div
                  key={group.id}
                  data-testid={`routing-group-row-${group.id}`}
                  data-selected={selected ? 'true' : 'false'}
                  className={cn(
                    'flex items-center justify-between gap-3 px-4 py-3.5 transition-colors',
                    selected
                      ? 'bg-surface/90 dark:bg-hover/40'
                      : 'hover:bg-surface/55 dark:hover:bg-hover/25',
                  )}
                >
                  <button
                    type="button"
                    data-testid={`routing-group-select-${group.id}`}
                    onClick={() => setSelectedGroupId(group.id)}
                    className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:ring-2 focus-visible:ring-brand/45 focus-visible:outline-none"
                  >
                    <div className="flex shrink-0 items-center -space-x-1">
                      {previewMembers.map((m) => {
                        const prov = providersById.get(m.providerId);
                        return (
                          <ProviderVendorIcon
                            key={m.id}
                            presetId={prov?.presetId}
                            name={prov?.name ?? m.providerId}
                            defaultModel={m.model}
                            size="xs"
                            className="ring-1 ring-surface"
                          />
                        );
                      })}
                    </div>

                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="truncate text-body-sm leading-5 font-semibold text-ink">
                          {group.name}
                        </span>
                        <span className="rounded-md bg-canvas/85 px-1.5 py-0.5 font-mono text-micro leading-4 text-ink-2 ring-1 ring-inset ring-line/60 dark:bg-page/60">
                          {group.virtualModelId}
                        </span>
                        <ValuePill tone="accent" className="text-micro">
                          {t(`settings.routing.strategy.${group.strategy}` as MessageKey)}
                        </ValuePill>
                        <ValuePill
                          tone={group.cacheSticky !== false ? 'green' : 'neutral'}
                          className="text-micro"
                        >
                          {group.cacheSticky !== false
                            ? t('settings.routing.cacheStickyOn')
                            : t('settings.routing.cacheStickyOff')}
                        </ValuePill>
                        <span className="text-micro text-ink-3 tabular-nums">
                          {t('settings.routing.memberCount', group.members.length)}
                        </span>
                      </div>

                      {memberChainText ? (
                        <span className="truncate text-caption leading-4 text-ink-3" title={memberChainText}>
                          {memberChainText}
                        </span>
                      ) : null}
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <Select
                      value={group.strategy}
                      onValueChange={(val) => changeGroupStrategy(group, val as RoutingStrategy)}
                    >
                      <SelectTrigger
                        size="xs"
                        className="w-28"
                        data-testid={`routing-group-strategy-${group.id}`}
                        aria-label={t('settings.routing.strategyLabel')}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {INLINE_STRATEGIES.map((s) => (
                          <SelectItem key={s} value={s}>
                            {t(`settings.routing.strategy.${s}` as MessageKey)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="text-ink-3 hover:text-ink"
                      data-testid={`routing-group-test-${group.id}`}
                      aria-label={t('settings.routing.testRoute')}
                      title={t('settings.routing.testRoute')}
                      onClick={() => testGroup(group.id)}
                    >
                      <PlayIcon className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="text-ink-3 hover:text-ink"
                      data-testid={`routing-group-edit-${group.id}`}
                      aria-label={t('common.edit')}
                      title={t('common.edit')}
                      onClick={() => openEdit(group)}
                    >
                      <PencilIcon className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="text-ink-3 hover:text-destructive"
                      data-testid={`routing-group-delete-${group.id}`}
                      aria-label={t('common.delete')}
                      title={t('common.delete')}
                      onClick={() => deleteGroup(group.id)}
                    >
                      <TrashIcon className="size-3.5" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      <RoutingGroupEditorDialog
        open={editorOpen}
        group={editingGroup}
        providers={providers}
        existingIds={routingGroups.map((g) => g.id)}
        onOpenChange={setEditorOpen}
      />
    </div>
  );
}
