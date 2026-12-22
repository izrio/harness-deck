/**
 * 设置 -> Agent -> 服务商：
 * 接入第三方编程套餐（火山方舟、智谱 GLM、阿里云百炼、Kimi 编程套餐、MiniMax、CLIProxyAPI）或自定义模型网关，
 * 将 API Key 安全保存在本机 SecretStorage，并支持一键绑定到底层 CLI Agent 与工作台智能体预设。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { copyTextToClipboard } from '../../lib/clipboard.ts';
import { PROVIDER_PRESETS, isProviderReadyForBackend, parseEffortsInput, type ProviderCooldownStatus, type ProviderGatewayLogEntry, type ProviderModelItem, type ProviderPreset, type ProviderView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import { setProtocolGatewayLocal, useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { ValuePill } from '../beautifului/index.ts';
import { AlertTriangleIcon, CheckIcon, CopyIcon, LogIcon, PlusIcon, RotateCcwIcon, RouteIcon, SparklesIcon } from '../icons.tsx';
import { editorFromPreset, editorFromProvider, emptyModelRow, nextRowKey, toEditableRow } from './providers/providerEditor.ts';
import type { EditableModelRow, ProviderEditorState } from './providers/providerEditor.ts';
import { GatewayLogsDialog } from './providers/GatewayLogsDialog.tsx';
import { PrivacyMaskingSection } from './providers/PrivacyMaskingSection.tsx';
import { SavedProviderCard, isProviderUsingGateway } from './providers/SavedProviderCard.tsx';
import { ProviderEditorForm } from './providers/ProviderEditorForm.tsx';
import { ProviderVendorIcon } from './providers/ProviderVendorIcon.tsx';
import { UsageLedgerSection } from './providers/UsageLedgerSection.tsx';

type ProviderFilter = 'all' | 'bound' | 'converted';

let fetchSeq = 1;

const EMPTY_GATEWAY_LOGS: readonly ProviderGatewayLogEntry[] = [];
const EMPTY_COOLDOWNS: readonly ProviderCooldownStatus[] = [];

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
  const backends = useView((s) => s.backends.items);
  const workbenchAgents = useView((s) => s.workbench.agents);
  const fetchResult = useView((s) => s.providerFetchResult);

  const customPreset = PROVIDER_PRESETS.find((p) => p.id === 'custom') ?? PROVIDER_PRESETS[0]!;

  const [editor, setEditor] = useState<ProviderEditorState | undefined>(undefined);
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [logsOpen, setLogsOpen] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchText, setBatchText] = useState('');
  const [formError, setFormError] = useState<string | undefined>();
  const [pendingFetchId, setPendingFetchId] = useState<number | undefined>();
  const [fetchError, setFetchError] = useState<string | undefined>();
  const [filter, setFilter] = useState<ProviderFilter>('all');
  const [copiedOrigin, setCopiedOrigin] = useState(false);
  const handledFetchRef = useRef<number>(-1);
  const quickPresets = useMemo(
    () => PROVIDER_PRESETS.filter((preset) => preset.id !== 'custom'),
    [],
  );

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

  const openAdd = (preset: ProviderPreset = customPreset) => {
    setFormError(undefined);
    setFetchError(undefined);
    setBatchOpen(false);
    setBatchText('');
    setDetailsOpen(true);
    setEditor(editorFromPreset(preset, locale));
  };

  const openEdit = (provider: ProviderView) => {
    setFormError(undefined);
    setFetchError(undefined);
    setBatchOpen(false);
    setBatchText('');
    setDetailsOpen(true);
    setEditor(editorFromProvider(provider));
  };

  const closeEditor = () => {
    setEditor(undefined);
    setFormError(undefined);
    setFetchError(undefined);
    setBatchOpen(false);
  };

  const selectPreset = (preset: ProviderPreset) => {
    setFormError(undefined);
    setFetchError(undefined);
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
        editor.openaiResponsesUrl.trim() ||
        editor.geminiUrl.trim()),
  );

  const boundCount = useMemo(
    () => providers.filter((p) => p.boundBackendIds.length > 0 || (p.boundAgentIds?.length ?? 0) > 0).length,
    [providers],
  );
  const convertedCount = useMemo(
    () => providers.filter((p) => isProviderUsingGateway(p, protocolGatewayEnabled)).length,
    [providers, protocolGatewayEnabled],
  );
  const filteredProviders = useMemo(
    () =>
      providers.filter((p) => {
        if (filter === 'bound') return p.boundBackendIds.length > 0 || (p.boundAgentIds?.length ?? 0) > 0;
        if (filter === 'converted') return isProviderUsingGateway(p, protocolGatewayEnabled);
        return true;
      }),
    [providers, filter, protocolGatewayEnabled],
  );

  const copyGatewayOrigin = () => {
    if (!protocolGatewayOrigin) return;
    void copyTextToClipboard(protocolGatewayOrigin).then((ok) => {
      if (!ok) return;
      setCopiedOrigin(true);
      setTimeout(() => setCopiedOrigin(false), 1_500);
    });
  };

  return (
    <div className="flex flex-col gap-5" data-testid="settings-providers">
      {/* 统一顶栏：标题 + 网关日志 + 主添加按钮 */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line/60 pb-4">
        <h2 className="m-0 text-heading font-semibold tracking-tight text-ink">
          {t('settings.providers.title')}
        </h2>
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

      {/* 本地协议转换网关与流式自动续传卡片 */}
      <section
        className={cn(
          'relative flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl border px-4 transition-colors',
          protocolGatewayEnabled
            ? 'border-green/30 bg-field/60 dark:bg-surface/70'
            : 'border-line/70 bg-field/55 dark:bg-surface/65',
        )}
        style={
          protocolGatewayEnabled
            ? {
                backgroundImage:
                  'radial-gradient(ellipse 46% 140% at 0% 50%, color-mix(in srgb, var(--green) 11%, transparent) 0%, transparent 100%)',
              }
            : undefined
        }
        data-testid="provider-protocol-gateway-card"
      >
        <div className="flex flex-wrap items-center justify-between gap-4 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span
              aria-hidden="true"
              className={cn(
                'flex size-8 shrink-0 items-center justify-center rounded-xl ring-1 ring-inset',
                protocolGatewayEnabled
                  ? 'bg-green-tint/55 text-green ring-green/25'
                  : 'bg-canvas/85 text-ink-3 ring-line/60 dark:bg-page/60',
              )}
            >
              <RouteIcon className="size-4" />
            </span>

            <div className="flex min-w-0 flex-col gap-0.5">
              <h3 className="m-0 text-body-sm leading-5 font-semibold text-ink">
                {t('settings.providers.gatewayName')}
              </h3>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-caption leading-4 text-ink-3">
                  {t('settings.providers.gatewayProtoTag')}
                </span>
                {protocolGatewayEnabled && protocolGatewayOrigin ? (
                  <button
                    type="button"
                    data-testid="provider-gateway-copy-btn"
                    title={t('settings.providers.copyOrigin')}
                    aria-label={t('settings.providers.copyOrigin')}
                    onClick={copyGatewayOrigin}
                    className="inline-flex items-center gap-1.5 rounded-full bg-green-tint/55 px-2 py-0.5 font-mono text-micro leading-4 text-green ring-1 ring-inset ring-green/25 transition-colors hover:bg-green-tint/80 tabular-nums"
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
            </div>
          </div>

          <Switch
            data-testid="provider-protocol-gateway-switch"
            aria-label={t('settings.providers.gatewayTitle')}
            checked={protocolGatewayEnabled}
            onCheckedChange={toggleProtocolGateway}
          />
        </div>

        <div className="flex items-center justify-between gap-4 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span
              aria-hidden="true"
              className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-canvas/85 text-ink-3 ring-1 ring-inset ring-line/60 dark:bg-page/60"
            >
              <SparklesIcon className="size-4" />
            </span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-body-sm leading-5 font-medium text-ink">
                {t('settings.providers.streamContinuation')}
              </span>
              <span className="text-caption leading-4 text-ink-3">
                {t('settings.providers.streamContinuationHint')}
              </span>
            </div>
          </div>
          <Switch
            data-testid="provider-stream-continuation-toggle"
            aria-label={t('settings.providers.streamContinuation')}
            checked={streamContinuationEnabled}
            onCheckedChange={(checked) =>
              postToHost({ type: 'setStreamContinuation', payload: { enabled: checked } })
            }
          />
        </div>
      </section>

      {/* 服务商冷却期警告横幅 */}
      {cooldowns.length > 0 ? (
        <section
          data-testid="provider-cooldown-banner"
          className="flex flex-col gap-2.5 rounded-2xl border border-orange/35 bg-orange-tint/60 px-4 py-3"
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

      {/* 筛选 Tabs（与「运行时」「账号」保持同源分段栏） */}
      {providers.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Tabs value={filter} onValueChange={(v) => setFilter(v as ProviderFilter)}>
            <TabsList
              className="h-8 rounded-lg bg-field/70 p-0.5 dark:bg-surface/80"
              data-testid="provider-filter-tabs"
            >
              <TabsTrigger value="all" className="gap-1.5 px-2.5 text-caption" data-testid="provider-filter-all">
                <span>{t('settings.providers.filterAll')}</span>
                <span className="font-mono text-micro opacity-70 tabular-nums">{providers.length}</span>
              </TabsTrigger>
              <TabsTrigger value="bound" className="gap-1.5 px-2.5 text-caption" data-testid="provider-filter-bound">
                <span>{t('settings.providers.filterBound')}</span>
                <span className="font-mono text-micro opacity-70 tabular-nums">{boundCount}</span>
              </TabsTrigger>
              <TabsTrigger
                value="converted"
                className="gap-1.5 px-2.5 text-caption"
                data-testid="provider-filter-converted"
              >
                <span>{t('settings.providers.filterConverted')}</span>
                <span className="font-mono text-micro opacity-70 tabular-nums">{convertedCount}</span>
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
      ) : null}

      {/* 双列 Bento 服务商卡片网格 */}
      {providers.length === 0 ? (
        <div
          className="rounded-2xl border border-dashed border-line/75 bg-field/40 px-4 py-8 text-center text-body-sm text-ink-3 dark:bg-surface/45"
          data-testid="providers-empty"
        >
          {t('settings.providers.empty')}
        </div>
      ) : filteredProviders.length === 0 ? (
        <div
          className="rounded-2xl border border-line/65 bg-field/40 px-4 py-8 text-center text-body-sm text-ink-3 dark:bg-surface/45"
          data-testid="providers-filter-empty"
        >
          {t('settings.providers.filterEmpty')}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-testid="providers-bento-grid">
          {filteredProviders.map((item) => (
            <SavedProviderCard
              key={item.id}
              provider={item}
              backends={backends}
              workbenchAgents={workbenchAgents}
              protocolGatewayEnabled={protocolGatewayEnabled}
              editing={editor?.editingId === item.id}
              onEdit={() => openEdit(item)}
              onDelete={() => deleteProvider(item.id)}
            />
          ))}
        </div>
      )}

      {/* 底部：带各厂商真实品牌图标的单行常用套餐快捷接入胶囊 */}
      <section className="flex flex-col gap-2.5 pt-1" data-testid="provider-quick-presets">
        <span className="text-caption font-medium text-ink-3">
          {t('settings.providers.quickPresetsTitle')}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {quickPresets.map((preset) => {
            const label = locale === 'en' ? preset.nameEn : preset.nameZh;
            return (
              <Button
                key={preset.id}
                type="button"
                variant="outline"
                size="sm"
                data-testid={`provider-quick-preset-${preset.id}`}
                className="gap-2 rounded-full border-line/70 bg-field/55 px-3 text-body-sm font-normal text-ink-2 hover:border-line-strong hover:bg-field/85 hover:text-ink dark:bg-surface/65 dark:hover:bg-surface/90"
                onClick={() => openAdd(preset)}
              >
                <ProviderVendorIcon presetId={preset.id} name={label} size="xs" />
                <span>{label}</span>
                <PlusIcon className="size-3 text-ink-3" />
              </Button>
            );
          })}
        </div>
      </section>

      {/* 端侧可逆隐私脱敏网关与本地持久化用量账本 */}
      <div className="flex flex-col gap-8 pt-2">
        <PrivacyMaskingSection />
        <UsageLedgerSection />
      </div>

      {/* 服务商新增 / 编辑弹窗 */}
      {editor ? (
        <ProviderEditorForm locale={locale} protocolGatewayEnabled={protocolGatewayEnabled} backends={backends} workbenchAgents={workbenchAgents} allProviders={providers} editor={editor} setEditor={setEditor} detailsOpen={detailsOpen} setDetailsOpen={setDetailsOpen} batchOpen={batchOpen} setBatchOpen={setBatchOpen} batchText={batchText} setBatchText={setBatchText} formError={formError} pendingFetchId={pendingFetchId} fetchError={fetchError} boundOwnerByBackend={boundOwnerByBackend} boundOwnerByWbAgent={boundOwnerByWbAgent} closeEditor={closeEditor} selectPreset={selectPreset} updateModelRow={updateModelRow} addModelRow={addModelRow} removeModelRow={removeModelRow} applyBatchPaste={applyBatchPaste} triggerFetchModels={triggerFetchModels} toggleBackendBind={toggleBackendBind} toggleWbAgentBind={toggleWbAgentBind} saveProvider={saveProvider} validModelOptions={validModelOptions} hasAnyUrl={hasAnyUrl} />
      ) : null}

      <GatewayLogsDialog open={logsOpen} logs={gatewayLogs} onOpenChange={setLogsOpen} />
    </div>
  );
}
