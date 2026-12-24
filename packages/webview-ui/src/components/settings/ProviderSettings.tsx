/**
 * 设置 -> Agent -> 服务商（参考 Magpie 重设计版）：
 * - 顶部统一页头 + 四子标签切换（服务商 / 路由组 / 隐私脱敏 / 用量账本）+ 网关日志与添加入口
 * - 单条紧凑本地协议转换网关与流式续传控制条
 * - 单列统一服务商列表卡片（搜索、筛选胶囊、冷却警告、备用链）
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { copyTextToClipboard } from '../../lib/clipboard.ts';
import {
  PROVIDER_PRESETS,
  isProviderReadyForBackend,
  parseEffortsInput,
  type ProviderCooldownStatus,
  type ProviderGatewayLogEntry,
  type ProviderModelItem,
  type ProviderModelMappingRule,
  type ProviderPreset,
  type ProviderView,
  type RoutingGroupView,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import { setProtocolGatewayLocal, useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { ValuePill } from '../beautifului/index.ts';
import { AlertTriangleIcon, CheckIcon, CopyIcon, LogIcon, PlusIcon, RotateCcwIcon, RouteIcon, SearchIcon } from '../icons.tsx';
import { editorFromPreset, editorFromProvider, emptyModelRow, nextRowKey, toEditableRow } from './providers/providerEditor.ts';
import type { EditableModelRow, ProviderEditorState } from './providers/providerEditor.ts';
import { GatewayLogsDialog } from './providers/GatewayLogsDialog.tsx';
import { PrivacyMaskingSection } from './providers/PrivacyMaskingSection.tsx';
import { RoutingGroupsSection } from './providers/RoutingGroupsSection.tsx';
import { SavedProviderCard, isProviderUsingGateway } from './providers/SavedProviderCard.tsx';
import { ProviderEditorForm } from './providers/ProviderEditorForm.tsx';
import { UsageLedgerSection } from './providers/UsageLedgerSection.tsx';

type ProviderSubTab = 'list' | 'routing' | 'privacy' | 'usage';
type ProviderFilter = 'all' | 'bound' | 'converted';

let fetchSeq = 1;

const EMPTY_GATEWAY_LOGS: readonly ProviderGatewayLogEntry[] = [];
const EMPTY_COOLDOWNS: readonly ProviderCooldownStatus[] = [];
const EMPTY_ROUTING_GROUPS: readonly RoutingGroupView[] = [];

function parseOptionalBoundedInt(raw: string, min: number, max: number): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Math.round(Number(trimmed));
  if (!Number.isFinite(parsed)) return undefined;
  return Math.min(max, Math.max(min, parsed));
}

export function ProviderSettings() {
  const t = useT();
  const locale = useView((s) => s.locale);
  const providers = useView((s) => s.providers.items);
  const protocolGatewayEnabled = useView((s) => s.providers.protocolGatewayEnabled === true);
  const protocolGatewayOrigin = useView((s) => s.providers.protocolGatewayOrigin);
  const streamContinuationEnabled = useView((s) => s.providers.streamContinuationEnabled === true);
  const cooldowns = useView((s) => s.providers.cooldowns ?? EMPTY_COOLDOWNS);
  const gatewayLogs = useView((s) => s.providers.gatewayLogs ?? EMPTY_GATEWAY_LOGS);
  const routingGroups = useView((s) => s.providers.routingGroups ?? EMPTY_ROUTING_GROUPS);
  const backends = useView((s) => s.backends.items);
  const workbenchAgents = useView((s) => s.workbench.agents);
  const fetchResult = useView((s) => s.providerFetchResult);

  const customPreset = PROVIDER_PRESETS.find((p) => p.id === 'custom') ?? PROVIDER_PRESETS[0]!;

  const [subTab, setSubTab] = useState<ProviderSubTab>('list');
  const [editor, setEditor] = useState<ProviderEditorState | undefined>(undefined);
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [logsOpen, setLogsOpen] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchText, setBatchText] = useState('');
  const [formError, setFormError] = useState<string | undefined>();
  const [pendingFetchId, setPendingFetchId] = useState<number | undefined>();
  const [fetchError, setFetchError] = useState<string | undefined>();
  const [filter, setFilter] = useState<ProviderFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [copiedOrigin, setCopiedOrigin] = useState(false);
  const handledFetchRef = useRef<number>(-1);

  useEffect(() => {
    if (!fetchResult || fetchResult.requestId !== pendingFetchId) return;
    if (handledFetchRef.current === fetchResult.requestId) return;
    handledFetchRef.current = fetchResult.requestId;
    setPendingFetchId(undefined);

    if (fetchResult.error) {
      setFetchError(fetchResult.error);
      return;
    }
    setFetchError(undefined);
    setEditor((curr) => {
      if (!curr) return curr;
      const existingNonEmpty = curr.models.filter((m) => m.id.trim().length > 0);
      const byId = new Map(existingNonEmpty.map((m) => [m.id, m]));
      const merged = [...existingNonEmpty];
      for (const remote of fetchResult.models) {
        if (!byId.has(remote.id)) {
          const row = toEditableRow(remote);
          byId.set(remote.id, row);
          merged.push(row);
        }
      }
      const nextRows = merged.length > 0 ? merged : [emptyModelRow()];
      const firstId = nextRows.find((r) => r.id.trim())?.id.trim() ?? '';
      return {
        ...curr,
        models: nextRows,
        defaultModel: curr.defaultModel || firstId,
        smallModel: curr.smallModel || firstId,
      };
    });
  }, [fetchResult, pendingFetchId]);

  const boundOwnerByBackend = useMemo(() => {
    const map = new Map<string, ProviderView>();
    for (const p of providers) {
      for (const bid of p.boundBackendIds) {
        map.set(bid, p);
      }
    }
    return map;
  }, [providers]);

  const boundOwnerByWbAgent = useMemo(() => {
    const map = new Map<string, ProviderView>();
    for (const p of providers) {
      for (const aid of p.boundAgentIds ?? []) {
        map.set(aid, p);
      }
    }
    return map;
  }, [providers]);

  const cooldownByProviderId = useMemo(() => {
    const map = new Map<string, ProviderCooldownStatus>();
    for (const cd of cooldowns) {
      map.set(cd.providerId, cd);
    }
    return map;
  }, [cooldowns]);

  const openAdd = (preset: ProviderPreset = customPreset) => {
    setFormError(undefined);
    setFetchError(undefined);
    setPendingFetchId(undefined);
    setBatchOpen(false);
    setBatchText('');
    setDetailsOpen(true);
    setEditor(editorFromPreset(preset, locale));
  };

  const openEdit = (provider: ProviderView) => {
    setFormError(undefined);
    setFetchError(undefined);
    setPendingFetchId(undefined);
    setBatchOpen(false);
    setBatchText('');
    setDetailsOpen(true);
    setEditor(editorFromProvider(provider));
  };

  const closeEditor = () => {
    setEditor(undefined);
    setFormError(undefined);
    setFetchError(undefined);
    setPendingFetchId(undefined);
    setBatchOpen(false);
  };

  const selectPreset = (preset: ProviderPreset) => {
    setFormError(undefined);
    setFetchError(undefined);
    setPendingFetchId(undefined);
    setDetailsOpen(true);
    setEditor((curr) => editorFromPreset(preset, locale, curr));
  };

  const updateModelRow = (rowKey: number, patch: Partial<EditableModelRow>) => {
    setEditor((curr) => {
      if (!curr) return curr;
      return {
        ...curr,
        models: curr.models.map((row) => (row.rowKey === rowKey ? { ...row, ...patch } : row)),
      };
    });
  };

  const addModelRow = () => {
    setEditor((curr) => (curr ? { ...curr, models: [...curr.models, emptyModelRow()] } : curr));
  };

  const removeModelRow = (rowKey: number) => {
    setEditor((curr) => {
      if (!curr) return curr;
      const filtered = curr.models.filter((r) => r.rowKey !== rowKey);
      return { ...curr, models: filtered.length > 0 ? filtered : [emptyModelRow()] };
    });
  };

  const applyBatchPaste = () => {
    if (!editor) return;
    const ids = batchText
      .split(/[\r\n,，;；]+/u)
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0) {
      setBatchOpen(false);
      return;
    }
    const existing = editor.models.filter((r) => r.id.trim().length > 0);
    const seen = new Set(existing.map((r) => r.id.trim()));
    const nextRows = [...existing];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      nextRows.push({
        rowKey: nextRowKey(),
        id,
        name: id,
        contextWindow: '',
        maxOutputTokens: '',
        effortsText: '',
        vision: false,
      });
    }
    const firstId = nextRows[0]?.id ?? '';
    setEditor({
      ...editor,
      models: nextRows.length > 0 ? nextRows : [emptyModelRow()],
      defaultModel: editor.defaultModel || firstId,
      smallModel: editor.smallModel || firstId,
    });
    setBatchText('');
    setBatchOpen(false);
  };

  const triggerFetchModels = () => {
    if (!editor) return;
    const reqId = fetchSeq++;
    setPendingFetchId(reqId);
    setFetchError(undefined);
    postToHost({
      type: 'fetchProviderModels',
      payload: {
        requestId: reqId,
        ...(editor.editingId ? { providerId: editor.editingId } : {}),
        ...(editor.apiKey.trim() ? { apiKey: editor.apiKey.trim() } : {}),
        ...(editor.anthropicUrl.trim() ? { anthropicUrl: editor.anthropicUrl.trim() } : {}),
        ...(editor.openaiChatUrl.trim() ? { openaiChatUrl: editor.openaiChatUrl.trim() } : {}),
        ...(editor.openaiResponsesUrl.trim() ? { openaiResponsesUrl: editor.openaiResponsesUrl.trim() } : {}),
      },
    });
  };

  const toggleBackendBind = (backendId: string, checked: boolean) => {
    setEditor((curr) => {
      if (!curr) return curr;
      const set = new Set(curr.boundBackendIds);
      if (checked) set.add(backendId);
      else set.delete(backendId);
      return { ...curr, boundBackendIds: [...set] };
    });
  };

  const toggleWbAgentBind = (agentId: string, checked: boolean) => {
    setEditor((curr) => {
      if (!curr) return curr;
      const set = new Set(curr.boundAgentIds);
      if (checked) set.add(agentId);
      else set.delete(agentId);
      return { ...curr, boundAgentIds: [...set] };
    });
  };

  const saveProvider = () => {
    if (!editor) return;
    const name = editor.name.trim();
    if (!name) {
      setFormError(t('settings.providers.validationName'));
      return;
    }

    const seenModels = new Set<string>();
    const cleanModels: ProviderModelItem[] = [];
    for (const row of editor.models) {
      const id = row.id.trim();
      if (!id || seenModels.has(id)) continue;
      seenModels.add(id);
      const efforts = parseEffortsInput(row.effortsText);
      cleanModels.push({
        id,
        ...(row.name.trim() ? { name: row.name.trim() } : {}),
        ...(row.contextWindow.trim() ? { contextWindow: row.contextWindow.trim() } : {}),
        ...(row.maxOutputTokens.trim() ? { maxOutputTokens: row.maxOutputTokens.trim() } : {}),
        ...(efforts.length > 0 ? { efforts } : {}),
        ...(row.vision ? { vision: true } : {}),
      });
    }

    const urls = {
      anthropicUrl: editor.anthropicUrl.trim(),
      openaiChatUrl: editor.openaiChatUrl.trim(),
      openaiResponsesUrl: editor.openaiResponsesUrl.trim(),
      geminiUrl: editor.geminiUrl.trim(),
      convertOpenaiToAnthropic: editor.convertOpenaiToAnthropic,
    };

    const hasConvertibleUrl = Boolean(urls.openaiChatUrl || urls.openaiResponsesUrl || urls.geminiUrl);
    const effectiveGatewayEnabled = protocolGatewayEnabled || (editor.convertOpenaiToAnthropic && hasConvertibleUrl);
    const validBoundBackends = editor.boundBackendIds.filter((bid) => {
      const backend = backends.find((b) => b.id === bid);
      return backend ? isProviderReadyForBackend(urls, backend, { protocolGatewayEnabled: effectiveGatewayEnabled }) : true;
    });

    if (editor.convertOpenaiToAnthropic && hasConvertibleUrl && !protocolGatewayEnabled) {
      setProtocolGatewayLocal(true);
    }

    const apiKeyPayload = editor.clearApiKey
      ? ''
      : editor.apiKey.trim().length > 0
        ? editor.apiKey.trim()
        : undefined;

    const resolvedDefault =
      (editor.defaultModel.trim() && seenModels.has(editor.defaultModel.trim())
        ? editor.defaultModel.trim()
        : undefined) ?? cleanModels[0]?.id;
    const resolvedSmall =
      (editor.smallModel.trim() && seenModels.has(editor.smallModel.trim())
        ? editor.smallModel.trim()
        : undefined) ?? resolvedDefault;

    const fallbackProviderIds = editor.fallbackProviderIds.filter((id) => id && id !== editor.editingId);
    const cooldownSeconds = parseOptionalBoundedInt(editor.cooldownSeconds, 5, 3_600);
    const answerTimeoutMs = parseOptionalBoundedInt(editor.answerTimeoutMs, 1_000, 300_000);

    const rawProxyUrl = editor.proxyUrl.trim();
    if (editor.proxyMode === 'custom') {
      let proxyUrlValid = false;
      if (rawProxyUrl) {
        try {
          const parsed = new URL(rawProxyUrl);
          proxyUrlValid =
            (parsed.protocol === 'http:' ||
              parsed.protocol === 'https:' ||
              parsed.protocol === 'socks5:' ||
              parsed.protocol === 'socks5h:') &&
            Boolean(parsed.hostname);
        } catch {
          proxyUrlValid = false;
        }
      }
      if (!proxyUrlValid) {
        setFormError(t('settings.providers.gov.validationProxyUrl'));
        return;
      }
    }

    const rawPriceRate = editor.priceRate.trim();
    let priceRate: number | undefined;
    if (rawPriceRate.length > 0) {
      const parsedRate = Number(rawPriceRate);
      if (!Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 100) {
        setFormError(t('settings.providers.gov.validationPriceRate'));
        return;
      }
      priceRate = Math.round(parsedRate * 10_000) / 10_000;
    }

    const seenMappingPatterns = new Set<string>();
    const modelMapping: ProviderModelMappingRule[] = [];
    for (const row of editor.modelMapping) {
      const pattern = row.pattern.trim();
      const target = row.target.trim();
      if (!pattern || !target || seenMappingPatterns.has(pattern)) continue;
      seenMappingPatterns.add(pattern);
      modelMapping.push({ pattern, target });
    }

    const keyPoolPayload: Array<{
      readonly id?: string;
      readonly label?: string;
      readonly apiKey?: string;
      readonly disabled?: boolean;
      readonly remove?: boolean;
    }> = [];
    for (const slot of editor.keyPool) {
      const label = slot.label.trim();
      const rawKey = slot.apiKey.trim();
      if (!slot.id && !rawKey) continue;
      keyPoolPayload.push({
        ...(slot.id ? { id: slot.id } : {}),
        ...(label ? { label } : {}),
        ...(rawKey ? { apiKey: rawKey } : {}),
        ...(slot.disabled ? { disabled: true } : {}),
      });
    }
    for (const removedId of editor.removedKeyPoolIds) {
      const cleanId = removedId.trim();
      if (!cleanId) continue;
      keyPoolPayload.push({ id: cleanId, remove: true });
    }

    postToHost({
      type: 'upsertProvider',
      payload: {
        ...(editor.editingId ? { id: editor.editingId } : {}),
        name,
        presetId: editor.presetId,
        ...(apiKeyPayload !== undefined ? { apiKey: apiKeyPayload } : {}),
        anthropicUrl: urls.anthropicUrl,
        openaiChatUrl: urls.openaiChatUrl,
        openaiResponsesUrl: urls.openaiResponsesUrl,
        geminiUrl: urls.geminiUrl,
        convertOpenaiToAnthropic: editor.convertOpenaiToAnthropic,
        fallbackProviderIds,
        ...(cooldownSeconds !== undefined ? { cooldownSeconds } : {}),
        ...(answerTimeoutMs !== undefined ? { answerTimeoutMs } : {}),
        proxyMode: editor.proxyMode,
        proxyUrl: editor.proxyMode === 'custom' ? editor.proxyUrl.trim() : '',
        ...(priceRate !== undefined ? { priceRate } : {}),
        modelMapping,
        keyRotation: editor.keyRotation,
        ...(keyPoolPayload.length > 0 ? { keyPool: keyPoolPayload } : {}),
        models: cleanModels,
        ...(resolvedDefault ? { defaultModel: resolvedDefault } : {}),
        ...(resolvedSmall ? { smallModel: resolvedSmall } : {}),
        boundBackendIds: validBoundBackends,
        boundAgentIds: [...editor.boundAgentIds],
      },
    });

    setEditor(undefined);
    setFormError(undefined);
  };

  const deleteProvider = (id: string) => {
    postToHost({ type: 'deleteProvider', payload: { id } });
    if (editor?.editingId === id) {
      setEditor(undefined);
    }
  };

  const validModelOptions = useMemo(() => {
    if (!editor) return [];
    const seen = new Set<string>();
    const out: { id: string; label: string }[] = [];
    for (const row of editor.models) {
      const id = row.id.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, label: row.name.trim() ? `${row.name.trim()} (${id})` : id });
    }
    return out;
  }, [editor]);

  const toggleProtocolGateway = (checked: boolean) => {
    setProtocolGatewayLocal(checked);
    postToHost({ type: 'setProtocolGateway', payload: { enabled: checked } });
  };

  const hasAnyUrl = Boolean(
    editor &&
      (editor.anthropicUrl.trim() ||
        editor.openaiChatUrl.trim() ||
        editor.openaiResponsesUrl.trim()),
  );

  const boundCount = useMemo(
    () => providers.filter((p) => p.boundBackendIds.length > 0 || (p.boundAgentIds?.length ?? 0) > 0).length,
    [providers],
  );
  const convertedCount = useMemo(
    () => providers.filter((p) => isProviderUsingGateway(p, protocolGatewayEnabled)).length,
    [providers, protocolGatewayEnabled],
  );
  const filteredProviders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return providers.filter((p) => {
      if (filter === 'bound' && p.boundBackendIds.length === 0 && (p.boundAgentIds?.length ?? 0) === 0) {
        return false;
      }
      if (filter === 'converted' && !isProviderUsingGateway(p, protocolGatewayEnabled)) {
        return false;
      }
      if (!q) return true;
      const hay = [
        p.name,
        p.anthropicUrl,
        p.openaiChatUrl,
        p.openaiResponsesUrl,
        p.geminiUrl,
        p.defaultModel,
        p.smallModel,
        ...p.models.flatMap((m) => [m.id, m.name]),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [providers, filter, protocolGatewayEnabled, searchQuery]);

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const copyGatewayOrigin = () => {
    if (!protocolGatewayOrigin) return;
    void copyTextToClipboard(protocolGatewayOrigin).then((ok) => {
      if (!ok) return;
      setCopiedOrigin(true);
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedOrigin(false);
        copyTimerRef.current = undefined;
      }, 1_500);
    });
  };

  const subTabs: ReadonlyArray<{
    readonly key: ProviderSubTab;
    readonly label: string;
    readonly count?: number;
  }> = [
    { key: 'list', label: t('settings.providers.subtab.list') },
    { key: 'routing', label: t('settings.providers.subtab.routing'), count: routingGroups.length },
    { key: 'privacy', label: t('settings.providers.subtab.privacy') },
    { key: 'usage', label: t('settings.providers.subtab.usage') },
  ];

  const filterOptions: ReadonlyArray<{ readonly key: ProviderFilter; readonly label: string; readonly count: number }> = [
    { key: 'all', label: t('settings.providers.filterAll'), count: providers.length },
    { key: 'bound', label: t('settings.providers.filterBound'), count: boundCount },
    { key: 'converted', label: t('settings.providers.filterConverted'), count: convertedCount },
  ];

  return (
    <div className="flex flex-col gap-5" data-testid="settings-providers">
      {/* 顶部统一页头：标题+计数 | 四子页切换 | 网关日志+主添加按钮 */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line/60 pb-4">
        <div className="flex items-center gap-2">
          <h2 className="m-0 text-heading font-semibold tracking-tight text-ink">
            {t('settings.providers.heading')}
          </h2>
          <span className="rounded-full bg-field px-2 py-0.5 font-mono text-caption text-ink-3 tabular-nums dark:bg-surface">
            {providers.length}
          </span>
        </div>

        <div
          role="group"
          aria-label={t('settings.providers.heading')}
          className="inline-flex h-ctl-sm max-w-full items-center gap-0.5 overflow-x-auto rounded-lg border border-line/65 bg-field/65 p-0.5 dark:bg-surface/75"
        >
          {subTabs.map((item) => (
            <Button
              key={item.key}
              type="button"
              variant="ghost"
              size="xs"
              aria-pressed={subTab === item.key}
              data-testid={`provider-subtab-${item.key}`}
              className={cn(
                'px-2.5',
                subTab === item.key
                  ? 'bg-surface font-medium text-ink shadow-xs hover:bg-surface hover:text-ink dark:bg-hover'
                  : 'text-ink-3 hover:text-ink',
              )}
              onClick={() => setSubTab(item.key)}
            >
              <span>{item.label}</span>
              {item.count !== undefined && item.count > 0 ? (
                <span
                  data-testid={`provider-subtab-count-${item.key}`}
                  className="rounded-full bg-field px-1.5 py-0 font-mono text-micro text-ink-3 tabular-nums dark:bg-page/60"
                >
                  {item.count}
                </span>
              ) : null}
            </Button>
          ))}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="text-ink-2 hover:text-ink"
            data-testid="provider-gateway-logs-btn"
            onClick={() => setLogsOpen(true)}
          >
            <LogIcon className="size-3.5" />
            <span>{t('settings.providers.gatewayLogsBtn')}</span>
            {gatewayLogs.length > 0 ? (
              <ValuePill
                tone={gatewayLogs.some((l) => l.level === 'error') ? 'red' : 'neutral'}
                className="px-1.5 py-0 text-micro"
              >
                {gatewayLogs.length}
              </ValuePill>
            ) : null}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            data-testid="provider-add-btn"
            onClick={() => openAdd()}
          >
            <PlusIcon className="size-3.5" />
            <span>{t('settings.providers.add')}</span>
          </Button>
        </div>
      </div>

      {subTab === 'list' ? (
        <>
          {/* 单条紧凑本地协议转换网关与流式续传控制条 */}
          <section
            className={cn(
              'flex flex-wrap items-center justify-between gap-3 rounded-2xl border bg-surface px-4 py-3 transition-colors dark:bg-surface/85',
              protocolGatewayEnabled ? 'border-green/35' : 'border-line/75',
            )}
            style={
              protocolGatewayEnabled
                ? {
                    backgroundImage:
                      'radial-gradient(ellipse 40% 180% at 0% 50%, color-mix(in srgb, var(--green) 10%, transparent) 0%, transparent 100%)',
                  }
                : undefined
            }
            data-testid="provider-protocol-gateway-card"
          >
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <span
                aria-hidden="true"
                className={cn(
                  'flex size-9 shrink-0 items-center justify-center rounded-xl ring-1 ring-inset',
                  protocolGatewayEnabled
                    ? 'bg-green-tint/70 text-green ring-green/25'
                    : 'bg-field text-ink-3 ring-line/60 dark:bg-page/60',
                )}
              >
                <RouteIcon className="size-4" />
              </span>

              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="m-0 text-body-sm leading-5 font-semibold text-ink">
                    {t('settings.providers.gatewayName')}
                  </h3>
                  {protocolGatewayEnabled && protocolGatewayOrigin ? (
                    <button
                      type="button"
                      data-testid="provider-gateway-copy-btn"
                      title={t('settings.providers.copyOrigin')}
                      aria-label={t('settings.providers.copyOrigin')}
                      onClick={copyGatewayOrigin}
                      className="inline-flex items-center gap-1.5 rounded-full bg-green-tint/70 px-2 py-0.5 font-mono text-micro leading-4 text-green ring-1 ring-inset ring-green/25 transition-colors hover:bg-green-tint tabular-nums"
                    >
                      <span className="size-1.5 shrink-0 rounded-full bg-green" />
                      <span>{protocolGatewayOrigin}</span>
                      {copiedOrigin ? (
                        <CheckIcon className="size-2.5 shrink-0" />
                      ) : (
                        <CopyIcon className="size-2.5 shrink-0 opacity-75" />
                      )}
                    </button>
                  ) : null}
                </div>
                <span className="text-caption leading-4 text-ink-3">
                  {t('settings.providers.gatewayProtoShort')}
                </span>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-3">
              <TooltipProvider delayDuration={150}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <label className="inline-flex cursor-pointer items-center gap-2 text-caption font-medium text-ink-2">
                      <span>{t('settings.providers.streamContinuationShort')}</span>
                      <Switch
                        data-testid="provider-stream-continuation-toggle"
                        aria-label={t('settings.providers.streamContinuation')}
                        checked={streamContinuationEnabled}
                        onCheckedChange={(checked) =>
                          postToHost({ type: 'setStreamContinuation', payload: { enabled: checked } })
                        }
                      />
                    </label>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-72">
                    {t('settings.providers.streamContinuationHint')}
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>

              <span className="h-4 w-px shrink-0 bg-line/70" aria-hidden="true" />

              <Switch
                data-testid="provider-protocol-gateway-switch"
                aria-label={t('settings.providers.gatewayTitle')}
                checked={protocolGatewayEnabled}
                onCheckedChange={toggleProtocolGateway}
              />
            </div>
          </section>

          {/* 紧凑单行搜索、筛选胶囊与冷却态提示 */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-44 flex-1 sm:max-w-xs">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
              <Input
                size="sm"
                data-testid="provider-search-input"
                className="pl-8"
                value={searchQuery}
                placeholder={t('settings.providers.searchPlaceholder')}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>

            <div className="flex flex-wrap items-center gap-1" data-testid="provider-filter-tabs">
              {filterOptions.map((opt) => (
                <Button
                  key={opt.key}
                  type="button"
                  size="xs"
                  variant={filter === opt.key ? 'secondary' : 'ghost'}
                  aria-pressed={filter === opt.key}
                  data-testid={`provider-filter-${opt.key}`}
                  className={cn(
                    'gap-1.5 rounded-full px-2.5 tabular-nums',
                    filter === opt.key
                      ? 'bg-ink text-canvas hover:bg-ink/90 hover:text-canvas'
                      : 'text-ink-2 hover:text-ink',
                  )}
                  onClick={() => setFilter(opt.key)}
                >
                  <span>{opt.label}</span>
                  <span className="font-mono text-micro opacity-75">{opt.count}</span>
                </Button>
              ))}
            </div>

            {cooldowns.length > 0 ? (
              <div className="ml-auto inline-flex items-center gap-1.5 rounded-full bg-orange-tint/80 py-0.5 pr-1 pl-2.5 text-caption font-medium text-orange ring-1 ring-inset ring-orange/25">
                <AlertTriangleIcon className="size-3.5 shrink-0" />
                <span>{t('settings.providers.cooldownChip', cooldowns.length)}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="rounded-full px-2 text-orange hover:bg-orange-tint hover:text-orange"
                  onClick={() => postToHost({ type: 'resetProviderCooldown', payload: {} })}
                >
                  {t('settings.providers.cooldownReset')}
                </Button>
              </div>
            ) : null}
          </div>

          {/* 冷却期详情横幅 */}
          {cooldowns.length > 0 ? (
            <section
              data-testid="provider-cooldown-banner"
              className="flex flex-col gap-2 rounded-2xl border border-orange/35 bg-orange-tint/55 px-4 py-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-body-sm font-semibold text-orange">
                  <AlertTriangleIcon className="size-4 shrink-0" />
                  <span>{t('settings.providers.cooldownBanner', cooldowns.length)}</span>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="provider-cooldown-reset-all"
                  onClick={() => postToHost({ type: 'resetProviderCooldown', payload: {} })}
                >
                  <RotateCcwIcon className="size-3" />
                  <span>{t('settings.providers.cooldownResetAll')}</span>
                </Button>
              </div>
              <div className="flex flex-col divide-y divide-orange/15">
                {cooldowns.map((cd) => {
                  const providerName = providers.find((p) => p.id === cd.providerId)?.name ?? cd.providerId;
                  const untilText = new Date(cd.until).toLocaleTimeString();
                  return (
                    <div
                      key={cd.providerId}
                      data-testid={`provider-cooldown-item-${cd.providerId}`}
                      className="flex flex-wrap items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-caption">
                        <span className="font-medium text-ink">{providerName}</span>
                        <span className="text-ink-2 tabular-nums">
                          {t('settings.providers.cooldownUntil', untilText, cd.consecutiveFailures)}
                        </span>
                        {cd.reason ? <span className="font-mono text-micro text-ink-3">{cd.reason}</span> : null}
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        data-testid={`provider-cooldown-reset-${cd.providerId}`}
                        onClick={() =>
                          postToHost({ type: 'resetProviderCooldown', payload: { providerId: cd.providerId } })
                        }
                      >
                        <RotateCcwIcon className="size-3" />
                        <span>{t('settings.providers.cooldownReset')}</span>
                      </Button>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* Magpie 单列统一服务商列表卡片 */}
          <Card
            data-testid="providers-list-card"
            className="gap-0 overflow-hidden rounded-2xl border border-line/75 bg-surface py-0 shadow-none dark:bg-surface/85"
          >
            {providers.length === 0 ? (
              <div className="px-4 py-10 text-center text-body-sm text-ink-3" data-testid="providers-empty">
                {t('settings.providers.empty')}
              </div>
            ) : filteredProviders.length === 0 ? (
              <div className="px-4 py-10 text-center text-body-sm text-ink-3" data-testid="providers-filter-empty">
                {t('settings.providers.filterEmpty')}
              </div>
            ) : (
              <div className="divide-y divide-line/55">
                {filteredProviders.map((item) => (
                  <SavedProviderCard
                    key={item.id}
                    provider={item}
                    backends={backends}
                    workbenchAgents={workbenchAgents}
                    allProviders={providers}
                    protocolGatewayEnabled={protocolGatewayEnabled}
                    cooldown={cooldownByProviderId.get(item.id)}
                    editing={editor?.editingId === item.id}
                    onEdit={() => openEdit(item)}
                    onDelete={() => deleteProvider(item.id)}
                    onResetCooldown={() =>
                      postToHost({ type: 'resetProviderCooldown', payload: { providerId: item.id } })
                    }
                  />
                ))}
              </div>
            )}
          </Card>
        </>
      ) : subTab === 'routing' ? (
        <RoutingGroupsSection />
      ) : subTab === 'privacy' ? (
        <PrivacyMaskingSection />
      ) : (
        <UsageLedgerSection />
      )}

      {/* 服务商新增 / 编辑弹窗（跨子页始终可用） */}
      {editor ? (
        <ProviderEditorForm locale={locale} protocolGatewayEnabled={protocolGatewayEnabled} backends={backends} workbenchAgents={workbenchAgents} allProviders={providers} editor={editor} setEditor={setEditor} detailsOpen={detailsOpen} setDetailsOpen={setDetailsOpen} batchOpen={batchOpen} setBatchOpen={setBatchOpen} batchText={batchText} setBatchText={setBatchText} formError={formError} pendingFetchId={pendingFetchId} fetchError={fetchError} boundOwnerByBackend={boundOwnerByBackend} boundOwnerByWbAgent={boundOwnerByWbAgent} closeEditor={closeEditor} selectPreset={selectPreset} updateModelRow={updateModelRow} addModelRow={addModelRow} removeModelRow={removeModelRow} applyBatchPaste={applyBatchPaste} triggerFetchModels={triggerFetchModels} toggleBackendBind={toggleBackendBind} toggleWbAgentBind={toggleWbAgentBind} saveProvider={saveProvider} validModelOptions={validModelOptions} hasAnyUrl={hasAnyUrl} />
      ) : null}

      <GatewayLogsDialog open={logsOpen} logs={gatewayLogs} onOpenChange={setLogsOpen} />
    </div>
  );
}
