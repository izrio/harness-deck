import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import {
  PROVIDER_PRESETS,
  backendProtocolCapability,
  isProviderReadyForBackend,
  type AgentProfile,
  type BackendView,
  type ProviderKeyRotation,
  type ProviderPreset,
  type ProviderProtocol,
  type ProviderProxyMode,
  type ProviderView,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useT, type MessageKey } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CoinsIcon,
  ErrorIcon,
  EyeIcon,
  EyeOffIcon,
  GlobeIcon,
  KeyIcon,
  LockIcon,
  PlusIcon,
  RefreshIcon,
  RouteIcon,
  SearchIcon,
  SpinnerIcon,
  TrashIcon,
} from '../../icons.tsx';
import { AgentMultiSelect, type AgentMultiSelectOption } from '../AgentMultiSelect.tsx';
import { ProviderModelTable } from './ProviderModelTable.tsx';
import { ProviderVendorIcon } from './ProviderVendorIcon.tsx';
import {
  emptyKeyPoolRow,
  emptyModelMappingRow,
  type EditableKeyPoolRow,
  type EditableModelMappingRow,
  type EditableModelRow,
  type ProviderEditorState,
} from './providerEditor.ts';

const MODEL_UNSET_VALUE = '__unset__';
const GATEWAY_PRESET_IDS = new Set(['magpie', 'cliproxyapi']);
const MAX_MODEL_PREVIEW_CHIPS = 6;

function extractHost(rawUrl?: string): string {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).host;
  } catch {
    return trimmed.replace(/^https?:\/\//iu, '').split('/')[0] ?? '';
  }
}

function getPresetHost(preset: ProviderPreset, locale: 'zh' | 'en'): string {
  const candidate =
    preset.anthropicUrl ?? preset.openaiChatUrl ?? preset.openaiResponsesUrl ?? preset.geminiUrl;
  const host = extractHost(candidate);
  if (host) return host;
  return locale === 'zh' ? preset.descZh : preset.descEn;
}

function formatProtocolSummary(urls: {
  readonly anthropicUrl: string;
  readonly openaiChatUrl: string;
  readonly openaiResponsesUrl: string;
  readonly geminiUrl: string;
}): string {
  const parts: string[] = [];
  if (urls.anthropicUrl.trim()) parts.push('Anthropic');
  if (urls.openaiChatUrl.trim() || urls.openaiResponsesUrl.trim()) parts.push('OpenAI');
  if (urls.geminiUrl.trim()) parts.push('Gemini');
  return parts.join(' · ');
}

function PresetCard({
  preset,
  locale,
  selected,
  alreadyAdded,
  onSelect,
}: {
  readonly preset: ProviderPreset;
  readonly locale: 'zh' | 'en';
  readonly selected: boolean;
  readonly alreadyAdded: boolean;
  readonly onSelect: () => void;
}) {
  const t = useT();
  const title = locale === 'zh' ? preset.nameZh : preset.nameEn;
  const host = getPresetHost(preset, locale);

  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      data-testid={`provider-preset-${preset.id}`}
      onClick={onSelect}
      className={cn(
        'relative flex min-w-0 items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
        selected
          ? 'border-brand bg-accent-tint/45 ring-1 ring-inset ring-brand/25 dark:bg-accent-tint/25'
          : 'border-line/75 bg-surface hover:border-line-strong hover:bg-hover/40 dark:bg-surface/75 dark:hover:bg-hover/35',
      )}
    >
      <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-field/85 dark:bg-page/60">
        <ProviderVendorIcon presetId={preset.id} name={title} size="sm" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center justify-between gap-1.5">
          <span className="truncate text-body-sm font-semibold text-ink">{title}</span>
          {alreadyAdded ? (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-green-tint px-1.5 py-0.5 text-micro leading-none font-medium text-green">
              <CheckIcon className="size-2.5" />
              <span>{t('settings.providers.modal.alreadyAdded')}</span>
            </span>
          ) : null}
        </div>
        <span className="truncate font-mono text-micro text-ink-3">{host}</span>
      </div>
      {selected ? (
        <span
          aria-hidden="true"
          className="absolute -top-1.5 -right-1.5 flex size-4 items-center justify-center rounded-full bg-brand text-brand-foreground shadow-xs"
        >
          <CheckIcon className="size-2.5" />
        </span>
      ) : null}
    </button>
  );
}

export function ProviderEditorForm({
  locale,
  protocolGatewayEnabled,
  backends,
  workbenchAgents,
  allProviders,
  editor,
  setEditor,
  detailsOpen,
  setDetailsOpen,
  batchOpen,
  setBatchOpen,
  batchText,
  setBatchText,
  formError,
  pendingFetchId,
  fetchError,
  boundOwnerByBackend,
  boundOwnerByWbAgent,
  closeEditor,
  selectPreset,
  updateModelRow,
  addModelRow,
  removeModelRow,
  applyBatchPaste,
  triggerFetchModels,
  toggleBackendBind,
  toggleWbAgentBind,
  saveProvider,
  validModelOptions,
  hasAnyUrl,
}: {
  locale: 'zh' | 'en';
  protocolGatewayEnabled: boolean;
  backends: readonly BackendView[];
  workbenchAgents: readonly AgentProfile[];
  allProviders: readonly ProviderView[];
  editor: ProviderEditorState;
  setEditor: Dispatch<SetStateAction<ProviderEditorState | undefined>>;
  detailsOpen: boolean;
  setDetailsOpen: Dispatch<SetStateAction<boolean>>;
  batchOpen: boolean;
  setBatchOpen: Dispatch<SetStateAction<boolean>>;
  batchText: string;
  setBatchText: (text: string) => void;
  formError: string | undefined;
  pendingFetchId: number | undefined;
  fetchError: string | undefined;
  boundOwnerByBackend: ReadonlyMap<string, ProviderView>;
  boundOwnerByWbAgent: ReadonlyMap<string, ProviderView>;
  closeEditor: () => void;
  selectPreset: (preset: ProviderPreset) => void;
  updateModelRow: (rowKey: number, patch: Partial<EditableModelRow>) => void;
  addModelRow: () => void;
  removeModelRow: (rowKey: number) => void;
  applyBatchPaste: () => void;
  triggerFetchModels: () => void;
  toggleBackendBind: (backendId: string, checked: boolean) => void;
  toggleWbAgentBind: (agentId: string, checked: boolean) => void;
  saveProvider: () => void;
  validModelOptions: readonly { readonly id: string; readonly label: string }[];
  hasAnyUrl: boolean;
}) {
  const t = useT();
  const [presetQuery, setPresetQuery] = useState('');
  const [showKey, setShowKey] = useState(false);

  useEffect(() => {
    setShowKey(false);
  }, [editor.editingId, editor.presetId]);

  const isAddMode = !editor.editingId;
  const titleText = editor.editingId
    ? t('settings.providers.editTitle', editor.name || editor.editingId)
    : t('settings.providers.addTitle');

  const urls = {
    anthropicUrl: editor.anthropicUrl,
    openaiChatUrl: editor.openaiChatUrl,
    openaiResponsesUrl: editor.openaiResponsesUrl,
    geminiUrl: editor.geminiUrl,
    convertOpenaiToAnthropic: editor.convertOpenaiToAnthropic,
  };
  const protocolSummary = formatProtocolSummary(urls);

  const activePreset = useMemo(
    () => PROVIDER_PRESETS.find((p) => p.id === editor.presetId),
    [editor.presetId],
  );
  const activeDisplayName =
    editor.name.trim() ||
    (activePreset
      ? activePreset.id === 'custom'
        ? t('settings.providers.modal.customTitle')
        : locale === 'zh'
          ? activePreset.nameZh
          : activePreset.nameEn
      : titleText);

  const addedPresetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const provider of allProviders) {
      if (provider.presetId) ids.add(provider.presetId);
    }
    return ids;
  }, [allProviders]);

  const { planPresets, gatewayPresets, customPreset } = useMemo(() => {
    const q = presetQuery.trim().toLowerCase();
    const matchesPreset = (preset: ProviderPreset) => {
      if (!q) return true;
      const hosts = [
        extractHost(preset.anthropicUrl),
        extractHost(preset.openaiChatUrl),
        extractHost(preset.openaiResponsesUrl),
        extractHost(preset.geminiUrl),
      ];
      return (
        preset.id.toLowerCase().includes(q) ||
        preset.nameZh.toLowerCase().includes(q) ||
        preset.nameEn.toLowerCase().includes(q) ||
        preset.descZh.toLowerCase().includes(q) ||
        preset.descEn.toLowerCase().includes(q) ||
        hosts.some((h) => h.toLowerCase().includes(q))
      );
    };

    const custom = PROVIDER_PRESETS.find((p) => p.id === 'custom');

    return {
      planPresets: PROVIDER_PRESETS.filter(
        (p) => p.id !== 'custom' && !GATEWAY_PRESET_IDS.has(p.id) && matchesPreset(p),
      ),
      gatewayPresets: PROVIDER_PRESETS.filter(
        (p) => GATEWAY_PRESET_IDS.has(p.id) && matchesPreset(p),
      ),
      customPreset: custom,
    };
  }, [presetQuery]);

  const fallbackCandidates = allProviders.filter((p) => p.id !== editor.editingId);
  const toggleFallbackProvider = (providerId: string, checked: boolean) => {
    setEditor((curr) => {
      if (!curr) return curr;
      const next = checked
        ? curr.fallbackProviderIds.includes(providerId)
          ? curr.fallbackProviderIds
          : [...curr.fallbackProviderIds, providerId]
        : curr.fallbackProviderIds.filter((id) => id !== providerId);
      return { ...curr, fallbackProviderIds: next };
    });
  };

  const addKeyPoolRow = () => {
    setEditor((curr) => (curr ? { ...curr, keyPool: [...curr.keyPool, emptyKeyPoolRow()] } : curr));
  };

  const updateKeyPoolRow = (rowKey: number, patch: Partial<EditableKeyPoolRow>) => {
    setEditor((curr) => {
      if (!curr) return curr;
      return {
        ...curr,
        keyPool: curr.keyPool.map((row) => (row.rowKey === rowKey ? { ...row, ...patch } : row)),
      };
    });
  };

  const removeKeyPoolRow = (rowKey: number) => {
    setEditor((curr) => {
      if (!curr) return curr;
      const target = curr.keyPool.find((row) => row.rowKey === rowKey);
      const nextRemoved =
        target?.id && !curr.removedKeyPoolIds.includes(target.id)
          ? [...curr.removedKeyPoolIds, target.id]
          : curr.removedKeyPoolIds;
      return {
        ...curr,
        keyPool: curr.keyPool.filter((row) => row.rowKey !== rowKey),
        removedKeyPoolIds: nextRemoved,
      };
    });
  };

  const addModelMappingRow = () => {
    setEditor((curr) =>
      curr ? { ...curr, modelMapping: [...curr.modelMapping, emptyModelMappingRow()] } : curr,
    );
  };

  const fillClaudeModelMapping = () => {
    setEditor((curr) => {
      if (!curr) return curr;
      const primaryTarget = curr.defaultModel.trim() || curr.models[0]?.id.trim() || '';
      const smallTarget = curr.smallModel.trim() || curr.models[curr.models.length - 1]?.id.trim() || primaryTarget;
      const presets: ReadonlyArray<{ readonly pattern: string; readonly target: string }> = [
        { pattern: 'claude-opus-*', target: primaryTarget },
        { pattern: 'claude-sonnet-*', target: primaryTarget },
        { pattern: 'claude-haiku-*', target: smallTarget },
      ];
      const existingPatterns = new Set(curr.modelMapping.map((r) => r.pattern.trim().toLowerCase()));
      const additions = presets
        .filter((item) => !existingPatterns.has(item.pattern))
        .map((item) => ({
          ...emptyModelMappingRow(),
          pattern: item.pattern,
          target: item.target,
        }));
      if (additions.length === 0) return curr;
      return {
        ...curr,
        modelMapping: [...curr.modelMapping, ...additions],
      };
    });
  };

  const updateModelMappingRow = (rowKey: number, patch: Partial<EditableModelMappingRow>) => {
    setEditor((curr) => {
      if (!curr) return curr;
      return {
        ...curr,
        modelMapping: curr.modelMapping.map((row) =>
          row.rowKey === rowKey ? { ...row, ...patch } : row,
        ),
      };
    });
  };

  const removeModelMappingRow = (rowKey: number) => {
    setEditor((curr) =>
      curr
        ? { ...curr, modelMapping: curr.modelMapping.filter((row) => row.rowKey !== rowKey) }
        : curr,
    );
  };

  const nowTs = Date.now();

  const hasConvertibleUrl = Boolean(
    urls.openaiChatUrl.trim() || urls.openaiResponsesUrl.trim() || urls.geminiUrl.trim(),
  );
  const gatewayOpts = {
    protocolGatewayEnabled:
      protocolGatewayEnabled || (editor.convertOpenaiToAnthropic && hasConvertibleUrl),
  };
  const protocolLabel = (p: ProviderProtocol) =>
    t(`settings.providers.protocol.${p}` as MessageKey);
  const backendOptions: AgentMultiSelectOption[] = backends.map((backend) => {
    const cap = backendProtocolCapability(backend);
    const ready = isProviderReadyForBackend(urls, backend, gatewayOpts);
    const currentOwner = boundOwnerByBackend.get(backend.id);
    const ownedByOther = currentOwner && currentOwner.id !== editor.editingId;
    let hint: string | undefined;
    if (cap.kind === 'account-only') {
      hint = t('settings.providers.bindAccountOnly', backend.name);
    } else if (!ready) {
      const joined = cap.protocols.map(protocolLabel).join(t('settings.providers.protocolOr'));
      hint = t('settings.providers.bindMissingUrls', joined);
    } else if (ownedByOther) {
      hint = t('settings.providers.boundElsewhere', currentOwner.name);
    }
    return {
      id: backend.id,
      name: backend.name,
      disabled: !ready,
      ...(hint ? { hint } : {}),
    };
  });
  const readyBoundBackendIds = backendOptions
    .filter((opt) => !opt.disabled && editor.boundBackendIds.includes(opt.id))
    .map((opt) => opt.id);

  const previewChips = validModelOptions.slice(0, MAX_MODEL_PREVIEW_CHIPS);
  const overflowCount = Math.max(0, validModelOptions.length - previewChips.length);

  return (
    <Dialog open onOpenChange={(open) => !open && closeEditor()}>
      <DialogContent
        data-testid="provider-editor"
        className={cn(
          'flex max-h-[88vh] flex-col gap-0 overflow-hidden p-0',
          isAddMode ? 'sm:max-w-3xl' : 'sm:max-w-2xl',
        )}
      >
        <DialogHeader className="shrink-0 border-b border-line/60 px-5 py-4 pr-12">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-1">
              <DialogTitle className="flex items-center gap-2.5 text-heading">
                <ProviderVendorIcon
                  presetId={editor.presetId}
                  name={editor.name}
                  defaultModel={editor.defaultModel}
                  size="sm"
                />
                <span className="truncate">{titleText}</span>
              </DialogTitle>
              <DialogDescription className="text-caption leading-snug text-ink-3">
                {t('settings.providers.modal.subtitle')}
              </DialogDescription>
            </div>

            {isAddMode ? (
              <div className="relative shrink-0">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
                <Input
                  size="sm"
                  className="w-44 pl-8"
                  data-testid="provider-preset-search"
                  value={presetQuery}
                  placeholder={t('settings.providers.modal.searchPlaceholder')}
                  onChange={(e) => setPresetQuery(e.target.value)}
                />
              </div>
            ) : null}
          </div>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
          {/* 分类预设网格（仅新增模式展示，避免编辑模式误点覆盖已有配置） */}
          {isAddMode ? (
            <div
              className="flex flex-col gap-3"
              role="radiogroup"
              aria-label={t('settings.providers.addTitle')}
              data-testid="provider-presets"
            >
              {planPresets.length > 0 || customPreset ? (
                <div className="flex flex-col gap-2">
                  <span className="text-caption font-medium text-ink-3">
                    {t('settings.providers.modal.sectionPlans')}
                  </span>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-3">
                    {planPresets.map((preset) => (
                      <PresetCard
                        key={preset.id}
                        preset={preset}
                        locale={locale}
                        selected={editor.presetId === preset.id}
                        alreadyAdded={addedPresetIds.has(preset.id)}
                        onSelect={() => selectPreset(preset)}
                      />
                    ))}

                    {customPreset ? (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={editor.presetId === customPreset.id}
                        data-testid="provider-preset-custom"
                        onClick={() => selectPreset(customPreset)}
                        className={cn(
                          'relative flex min-w-0 items-center gap-2.5 rounded-xl border border-dashed px-3 py-2.5 text-left transition-colors outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
                          editor.presetId === customPreset.id
                            ? 'border-brand bg-accent-tint/45 ring-1 ring-inset ring-brand/25 dark:bg-accent-tint/25'
                            : 'border-line-strong/80 bg-field/35 hover:border-brand/60 hover:bg-hover/45 dark:bg-page/35',
                        )}
                      >
                        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-canvas text-ink-3 dark:bg-surface">
                          <PlusIcon className="size-4" />
                        </div>
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate text-body-sm font-medium text-ink">
                            {t('settings.providers.modal.customTitle')}
                          </span>
                          <span className="truncate text-micro text-ink-3">
                            {t('settings.providers.modal.customDesc')}
                          </span>
                        </div>
                        {editor.presetId === customPreset.id ? (
                          <span
                            aria-hidden="true"
                            className="absolute -top-1.5 -right-1.5 flex size-4 items-center justify-center rounded-full bg-brand text-brand-foreground shadow-xs"
                          >
                            <CheckIcon className="size-2.5" />
                          </span>
                        ) : null}
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {gatewayPresets.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <span className="text-caption font-medium text-ink-3">
                    {t('settings.providers.modal.sectionGateways')}
                  </span>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-3">
                    {gatewayPresets.map((preset) => (
                      <PresetCard
                        key={preset.id}
                        preset={preset}
                        locale={locale}
                        selected={editor.presetId === preset.id}
                        alreadyAdded={addedPresetIds.has(preset.id)}
                        onSelect={() => selectPreset(preset)}
                      />
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* 底部内嵌快捷配置面板 */}
          <div className="flex flex-col gap-4 rounded-xl border border-line/65 bg-field/45 p-4 dark:bg-page/40">
            {/* 快捷面板头部行 */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <ProviderVendorIcon
                  presetId={editor.presetId}
                  name={editor.name}
                  defaultModel={editor.defaultModel}
                  size="sm"
                />
                <span className="truncate text-body-sm font-semibold text-ink">
                  {activeDisplayName}
                </span>
                {protocolSummary ? (
                  <span className="truncate rounded-md bg-canvas/80 px-1.5 py-0.5 text-micro font-medium text-ink-3 dark:bg-surface/80">
                    {protocolSummary}
                  </span>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={!hasAnyUrl || pendingFetchId !== undefined}
                  data-testid="provider-quick-fetch-models"
                  onClick={triggerFetchModels}
                >
                  {pendingFetchId !== undefined ? (
                    <>
                      <SpinnerIcon className="size-3" />
                      <span>{t('settings.providers.fetchingModels')}</span>
                    </>
                  ) : (
                    <>
                      <RefreshIcon className="size-3" />
                      <span>{t('settings.providers.fetchModels')}</span>
                    </>
                  )}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-ink-2 hover:text-ink"
                  data-testid="provider-config-toggle"
                  aria-expanded={detailsOpen}
                  onClick={() => setDetailsOpen((v) => !v)}
                >
                  <span>
                    {detailsOpen
                      ? t('settings.providers.modal.collapseAdvanced')
                      : t('settings.providers.modal.expandAdvanced')}
                  </span>
                  {detailsOpen ? (
                    <ChevronDownIcon className="size-3.5" />
                  ) : (
                    <ChevronRightIcon className="size-3.5" />
                  )}
                </Button>
              </div>
            </div>

            {/* 名称 & API Key 双列行 */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5">
                <span className="text-body-sm font-medium text-ink-2">
                  {t('settings.providers.name')}
                </span>
                <Input
                  size="sm"
                  data-testid="provider-form-name"
                  value={editor.name}
                  placeholder={t('settings.providers.namePlaceholder')}
                  onChange={(e) => setEditor({ ...editor, name: e.target.value })}
                />
              </label>

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-body-sm font-medium text-ink-2">
                    {t('settings.providers.apiKey')}
                  </span>
                  {editor.hasSavedApiKey ? (
                    editor.clearApiKey ? (
                      <Button
                        type="button"
                        variant="link"
                        size="xs"
                        className="h-auto p-0 text-caption"
                        data-testid="provider-restore-apikey"
                        onClick={() => setEditor({ ...editor, clearApiKey: false })}
                      >
                        {t('settings.providers.apiKeyRestore')}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="link"
                        size="xs"
                        className="h-auto p-0 text-caption text-destructive"
                        data-testid="provider-clear-apikey"
                        onClick={() => setEditor({ ...editor, clearApiKey: true, apiKey: '' })}
                      >
                        {t('settings.providers.apiKeyClear')}
                      </Button>
                    )
                  ) : null}
                </div>
                <div className="relative">
                  <Input
                    size="sm"
                    type={showKey ? 'text' : 'password'}
                    autoComplete="off"
                    className="pr-9"
                    data-testid="provider-form-apikey"
                    value={editor.apiKey}
                    placeholder={
                      editor.clearApiKey
                        ? t('settings.providers.apiKeyWillClear')
                        : editor.hasSavedApiKey
                          ? t('settings.providers.apiKeySavedPlaceholder')
                          : t('settings.providers.apiKeyPlaceholder')
                    }
                    onChange={(e) =>
                      setEditor({ ...editor, apiKey: e.target.value, clearApiKey: false })
                    }
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="absolute top-1/2 right-1 -translate-y-1/2 text-ink-3 hover:text-ink"
                    aria-label={
                      showKey
                        ? t('settings.providers.modal.hideKey')
                        : t('settings.providers.modal.showKey')
                    }
                    aria-pressed={showKey}
                    title={
                      showKey
                        ? t('settings.providers.modal.hideKey')
                        : t('settings.providers.modal.showKey')
                    }
                    data-testid="provider-toggle-apikey-visibility"
                    onClick={() => setShowKey((v) => !v)}
                  >
                    {showKey ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
                  </Button>
                </div>
              </div>
            </div>

            {/* Magpie 风格模型胶囊预览行 */}
            {previewChips.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-caption font-medium text-ink-2">
                  {t('settings.providers.modelsTitle')}
                </span>
                {previewChips.map((opt) => (
                  <span
                    key={opt.id}
                    className="inline-flex items-center gap-1 rounded-full bg-accent-tint/70 px-2.5 py-0.5 font-mono text-micro font-medium text-accent-ink ring-1 ring-inset ring-brand/25"
                  >
                    <CheckIcon className="size-2.5" />
                    <span>{opt.id}</span>
                  </span>
                ))}
                {overflowCount > 0 ? (
                  <span className="inline-flex items-center rounded-full bg-canvas/80 px-2 py-0.5 font-mono text-micro font-medium text-ink-3 ring-1 ring-inset ring-line/65 dark:bg-surface/80">
                    +{overflowCount}
                  </span>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-ink-2 hover:text-ink"
                  onClick={() => {
                    setDetailsOpen(true);
                    setBatchOpen(true);
                  }}
                >
                  <PlusIcon className="size-3" />
                  <span>{t('settings.providers.batchPaste')}</span>
                </Button>
              </div>
            ) : null}

            {fetchError && !detailsOpen ? (
              <div className="text-caption text-destructive" role="alert" data-testid="provider-fetch-error">
                {fetchError}
              </div>
            ) : null}

            {/* 绑定智能体 */}
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <span className="text-body-sm font-medium text-ink-2">
                  {t('settings.providers.bindTitle')}
                </span>
                <AgentMultiSelect
                  agents={backendOptions}
                  value={readyBoundBackendIds}
                  variant="pill"
                  ariaLabel={t('settings.providers.bindTitle')}
                  testId="provider-bind-backends"
                  testIdPrefix="provider-bind-backend"
                  className="gap-1.5"
                  onChange={(nextIds) => {
                    const prevSet = new Set(readyBoundBackendIds);
                    const nextSet = new Set(nextIds);
                    for (const id of nextIds) {
                      if (!prevSet.has(id)) toggleBackendBind(id, true);
                    }
                    for (const id of readyBoundBackendIds) {
                      if (!nextSet.has(id)) toggleBackendBind(id, false);
                    }
                  }}
                />
              </div>

              {workbenchAgents.length > 0 ? (
                <div className="flex flex-col gap-2 rounded-xl bg-canvas/70 p-3 dark:bg-page/45">
                  <span className="text-caption font-medium text-ink-2">
                    {t('settings.providers.bindWorkbenchAgents')}
                  </span>
                  <div
                    className="flex flex-wrap items-center gap-x-4 gap-y-1.5"
                    data-testid="provider-bind-wb-agents"
                  >
                    {workbenchAgents.map((agent) => {
                      const checked = editor.boundAgentIds.includes(agent.id);
                      const owner = boundOwnerByWbAgent.get(agent.id);
                      const ownedByOther = owner && owner.id !== editor.editingId;
                      return (
                        <label
                          key={agent.id}
                          className="inline-flex cursor-pointer items-center gap-1.5 text-body-sm text-ink"
                        >
                          <Checkbox
                            data-testid={`provider-bind-wb-agent-${agent.id}`}
                            checked={checked}
                            onCheckedChange={(val) => toggleWbAgentBind(agent.id, val === true)}
                          />
                          <span>{agent.name}</span>
                          {ownedByOther ? (
                            <span className="text-caption text-ink-3">
                              ({t('settings.providers.boundElsewhere', owner.name)})
                            </span>
                          ) : null}
                        </label>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>

            {/* 展开区：端点地址、故障转移策略、完整模型表、默认/小模型 */}
            {detailsOpen ? (
              <div
                className="flex flex-col gap-4 border-t border-line/60 pt-4"
                data-testid="provider-config-section"
              >
                {/* 四协议地址 */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="flex flex-col gap-1.5">
                    <span className="text-caption font-medium text-ink-2">
                      {t('settings.providers.urlAnthropic')}
                    </span>
                    <Input
                      size="sm"
                      data-testid="provider-url-anthropic"
                      className="font-mono text-body-sm"
                      placeholder="https://api.anthropic.com"
                      value={editor.anthropicUrl}
                      onChange={(e) => setEditor({ ...editor, anthropicUrl: e.target.value })}
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-caption font-medium text-ink-2">
                      {t('settings.providers.urlOpenaiChat')}
                    </span>
                    <Input
                      size="sm"
                      data-testid="provider-url-openai-chat"
                      className="font-mono text-body-sm"
                      placeholder="https://api.openai.com/v1"
                      value={editor.openaiChatUrl}
                      onChange={(e) => setEditor({ ...editor, openaiChatUrl: e.target.value })}
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-caption font-medium text-ink-2">
                      {t('settings.providers.urlOpenaiResponses')}
                    </span>
                    <Input
                      size="sm"
                      data-testid="provider-url-openai-responses"
                      className="font-mono text-body-sm"
                      placeholder="https://api.openai.com/v1"
                      value={editor.openaiResponsesUrl}
                      onChange={(e) =>
                        setEditor({ ...editor, openaiResponsesUrl: e.target.value })
                      }
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-caption font-medium text-ink-2">
                      {t('settings.providers.geminiUrl')}
                    </span>
                    <Input
                      size="sm"
                      data-testid="provider-form-gemini-url"
                      className="font-mono text-body-sm"
                      placeholder={t('settings.providers.geminiUrlPlaceholder')}
                      value={editor.geminiUrl}
                      onChange={(e) => setEditor({ ...editor, geminiUrl: e.target.value })}
                    />
                  </label>
                </div>

                {editor.openaiChatUrl.trim() ||
                editor.openaiResponsesUrl.trim() ||
                editor.geminiUrl.trim() ? (
                  <div className="rounded-xl bg-canvas/70 px-3 py-2.5 dark:bg-page/45">
                    <label className="inline-flex cursor-pointer items-center gap-2 text-body-sm font-medium text-ink">
                      <Checkbox
                        data-testid="provider-convert-openai"
                        checked={editor.convertOpenaiToAnthropic}
                        onCheckedChange={(val) =>
                          setEditor({ ...editor, convertOpenaiToAnthropic: val === true })
                        }
                      />
                      <span>{t('settings.providers.convertOpenaiLabel')}</span>
                    </label>
                  </div>
                ) : null}

                {/* 精细治理：多 API Key 池、独立代理、自定义计费倍率与灵活模型映射 */}
                <div
                  data-testid="provider-governance-card"
                  className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-xl border border-line/60 bg-canvas/70 dark:bg-page/50"
                >
                  {/* A. 多 API Key 密钥池 */}
                  <div className="flex flex-col gap-2.5 p-3.5" data-testid="provider-key-pool-section">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <div className="flex items-center gap-1.5">
                          <KeyIcon className="size-3.5 shrink-0 text-ink-2" />
                          <span className="text-body-sm font-semibold text-ink">
                            {t('settings.providers.gov.keyPoolTitle')}
                          </span>
                          {editor.keyPool.length > 0 ? (
                            <span className="rounded-full bg-field px-1.5 py-0.5 font-mono text-micro leading-none text-ink-2 tabular-nums dark:bg-surface">
                              {t('settings.providers.gov.keyPoolBadge', editor.keyPool.length)}
                            </span>
                          ) : null}
                        </div>
                        <span className="text-caption leading-4 text-ink-3">
                          {t('settings.providers.gov.keyPoolHint')}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <Select
                          value={editor.keyRotation}
                          onValueChange={(value) =>
                            setEditor((curr) =>
                              curr ? { ...curr, keyRotation: value as ProviderKeyRotation } : curr,
                            )
                          }
                        >
                          <SelectTrigger
                            size="xs"
                            className="w-36"
                            data-testid="provider-key-rotation"
                            aria-label={t('settings.providers.gov.keyRotationLabel')}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="rotate">
                              {t('settings.providers.gov.keyRotationRotate')}
                            </SelectItem>
                            <SelectItem value="order">
                              {t('settings.providers.gov.keyRotationOrder')}
                            </SelectItem>
                          </SelectContent>
                        </Select>

                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          data-testid="provider-key-pool-add"
                          onClick={addKeyPoolRow}
                        >
                          <PlusIcon className="size-3" />
                          <span>{t('settings.providers.gov.keyAdd')}</span>
                        </Button>
                      </div>
                    </div>

                    {editor.keyPool.length > 0 ? (
                      <div className="flex flex-col divide-y divide-line/45 rounded-lg border border-line/55 bg-surface/65 px-2.5 dark:bg-surface/40">
                        {editor.keyPool.map((slot, idx) => {
                          const isCooling =
                            slot.cooldownUntil !== undefined && slot.cooldownUntil > nowTs;
                          const coolingSec = isCooling
                            ? Math.max(1, Math.ceil((slot.cooldownUntil! - nowTs) / 1000))
                            : 0;
                          const hasKeyValue = slot.hasSecret || slot.apiKey.trim().length > 0;
                          const secretPlaceholder =
                            slot.hasSecret && slot.maskedPreview
                              ? t('settings.providers.gov.keySavedMask', slot.maskedPreview)
                              : slot.hasSecret
                                ? t('settings.providers.apiKeySavedPlaceholder')
                                : t('settings.providers.gov.keySecretPlaceholder');
                          return (
                            <div
                              key={slot.rowKey}
                              data-testid={`provider-key-slot-${idx}`}
                              className="flex flex-wrap items-center gap-2 py-2"
                            >
                              <span
                                aria-hidden="true"
                                className={cn(
                                  'size-1.5 shrink-0 rounded-full',
                                  isCooling
                                    ? 'bg-orange'
                                    : !slot.disabled && hasKeyValue
                                      ? 'bg-green'
                                      : 'bg-line-strong',
                                )}
                              />
                              <Input
                                size="sm"
                                data-testid={`provider-key-slot-label-${idx}`}
                                aria-label={t('settings.providers.gov.keyLabelPlaceholder')}
                                className="min-w-28 flex-1 sm:w-36 sm:flex-none"
                                placeholder={t('settings.providers.gov.keyLabelPlaceholder')}
                                value={slot.label}
                                onChange={(e) =>
                                  updateKeyPoolRow(slot.rowKey, { label: e.target.value })
                                }
                              />
                              <Input
                                size="sm"
                                type="password"
                                autoComplete="off"
                                data-testid={`provider-key-slot-secret-${idx}`}
                                aria-label={t('settings.providers.gov.keySecretPlaceholder')}
                                className="min-w-36 flex-1 font-mono text-body-sm"
                                placeholder={secretPlaceholder}
                                value={slot.apiKey}
                                onChange={(e) =>
                                  updateKeyPoolRow(slot.rowKey, { apiKey: e.target.value })
                                }
                              />
                              {isCooling ? (
                                <span
                                  data-testid={`provider-key-slot-cooling-${idx}`}
                                  title={slot.cooldownReason}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-orange-tint px-2 py-0.5 font-mono text-micro leading-4 font-medium text-orange tabular-nums"
                                >
                                  <span>{t('settings.providers.gov.keyCooling')}</span>
                                  <span>{coolingSec}s</span>
                                </span>
                              ) : null}
                              <Switch
                                size="sm"
                                data-testid={`provider-key-slot-toggle-${idx}`}
                                aria-label={
                                  slot.label.trim() || t('settings.providers.gov.keyPoolTitle')
                                }
                                checked={!slot.disabled}
                                onCheckedChange={(checked) =>
                                  updateKeyPoolRow(slot.rowKey, { disabled: !checked })
                                }
                              />
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                data-testid={`provider-key-slot-remove-${idx}`}
                                aria-label={t('common.delete')}
                                className="shrink-0 text-ink-3 hover:text-destructive"
                                onClick={() => removeKeyPoolRow(slot.rowKey)}
                              >
                                <TrashIcon className="size-3.5" />
                              </Button>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>

                  {/* B. 独立网络代理 & C. 自定义计费倍率（双列等高布局） */}
                  <div className="grid grid-cols-1 divide-y divide-line/55 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                    {/* B. 独立网络代理 */}
                    <div className="flex flex-col gap-2 p-3.5" data-testid="provider-proxy-section">
                      <div className="flex items-center gap-1.5">
                        <GlobeIcon className="size-3.5 shrink-0 text-ink-2" />
                        <span className="text-body-sm font-semibold text-ink">
                          {t('settings.providers.gov.proxyTitle')}
                        </span>
                      </div>
                      <Select
                        value={editor.proxyMode}
                        onValueChange={(value) =>
                          setEditor((curr) =>
                            curr ? { ...curr, proxyMode: value as ProviderProxyMode } : curr,
                          )
                        }
                      >
                        <SelectTrigger
                          size="sm"
                          className="w-full"
                          data-testid="provider-proxy-mode"
                          aria-label={t('settings.providers.gov.proxyTitle')}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="follow">
                            {t('settings.providers.gov.proxyFollow')}
                          </SelectItem>
                          <SelectItem value="direct">
                            {t('settings.providers.gov.proxyDirect')}
                          </SelectItem>
                          <SelectItem value="custom">
                            {t('settings.providers.gov.proxyCustom')}
                          </SelectItem>
                        </SelectContent>
                      </Select>

                      {editor.proxyMode === 'custom' ? (
                        <Input
                          size="sm"
                          data-testid="provider-proxy-url"
                          aria-label={t('settings.providers.gov.proxyCustom')}
                          className="font-mono text-body-sm"
                          placeholder={t('settings.providers.gov.proxyUrlPlaceholder')}
                          value={editor.proxyUrl}
                          onChange={(e) =>
                            setEditor((curr) =>
                              curr ? { ...curr, proxyUrl: e.target.value } : curr,
                            )
                          }
                        />
                      ) : null}
                    </div>

                    {/* C. 自定义计费倍率 */}
                    <div
                      className="flex flex-col gap-2 p-3.5"
                      data-testid="provider-price-rate-section"
                    >
                      <div className="flex items-center gap-1.5">
                        <CoinsIcon className="size-3.5 shrink-0 text-ink-2" />
                        <span className="text-body-sm font-semibold text-ink">
                          {t('settings.providers.gov.priceRateTitle')}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Input
                          size="sm"
                          type="number"
                          step="0.05"
                          min={0}
                          max={100}
                          placeholder="1.00"
                          data-testid="provider-price-rate"
                          aria-label={t('settings.providers.gov.priceRateTitle')}
                          className="w-28 font-mono text-body-sm tabular-nums"
                          value={editor.priceRate}
                          onChange={(e) =>
                            setEditor((curr) =>
                              curr ? { ...curr, priceRate: e.target.value } : curr,
                            )
                          }
                        />
                        <span className="text-caption whitespace-nowrap text-ink-2">
                          {t('settings.providers.gov.priceRateSuffix')}
                        </span>
                      </div>
                      <span className="text-micro leading-4 text-ink-3">
                        {t('settings.providers.gov.priceRateHint')}
                      </span>
                    </div>
                  </div>

                  {/* D. 灵活模型映射表 */}
                  <div
                    className="flex flex-col gap-2.5 p-3.5"
                    data-testid="provider-model-mapping-section"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <div className="flex items-center gap-1.5">
                          <RouteIcon className="size-3.5 shrink-0 text-ink-2" />
                          <span className="text-body-sm font-semibold text-ink">
                            {t('settings.providers.gov.modelMappingTitle')}
                          </span>
                        </div>
                        <span className="text-caption leading-4 text-ink-3">
                          {t('settings.providers.gov.modelMappingHint')}
                        </span>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          data-testid="provider-model-mapping-quick-claude"
                          className="text-ink-2 hover:text-ink"
                          onClick={fillClaudeModelMapping}
                        >
                          <span>{t('settings.providers.gov.modelMappingQuickClaude')}</span>
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          data-testid="provider-model-mapping-add"
                          onClick={addModelMappingRow}
                        >
                          <PlusIcon className="size-3" />
                          <span>{t('settings.providers.gov.modelMappingAdd')}</span>
                        </Button>
                      </div>
                    </div>

                    {editor.modelMapping.length === 0 ? (
                      <p
                        className="m-0 text-caption text-ink-3"
                        data-testid="provider-model-mapping-empty"
                      >
                        {t('settings.providers.gov.modelMappingEmpty')}
                      </p>
                    ) : (
                      <div className="flex flex-col gap-1.5">
                        {editor.modelMapping.map((rule, idx) => (
                          <div
                            key={rule.rowKey}
                            data-testid={`provider-model-mapping-row-${idx}`}
                            className="flex flex-col gap-1.5 sm:flex-row sm:items-center"
                          >
                            <Input
                              size="sm"
                              data-testid={`provider-model-mapping-pattern-${idx}`}
                              aria-label={t('settings.providers.gov.modelMappingPattern')}
                              className="min-w-0 flex-1 font-mono text-body-sm"
                              placeholder={t('settings.providers.gov.modelMappingPattern')}
                              value={rule.pattern}
                              onChange={(e) =>
                                updateModelMappingRow(rule.rowKey, { pattern: e.target.value })
                              }
                            />
                            <ArrowRightIcon className="hidden size-3.5 shrink-0 text-ink-3 sm:inline-block" />
                            <Input
                              size="sm"
                              data-testid={`provider-model-mapping-target-${idx}`}
                              aria-label={t('settings.providers.gov.modelMappingTarget')}
                              className="min-w-0 flex-1 font-mono text-body-sm"
                              placeholder={t('settings.providers.gov.modelMappingTarget')}
                              value={rule.target}
                              onChange={(e) =>
                                updateModelMappingRow(rule.rowKey, { target: e.target.value })
                              }
                            />
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              data-testid={`provider-model-mapping-remove-${idx}`}
                              aria-label={t('common.delete')}
                              className="shrink-0 self-end text-ink-3 hover:text-destructive sm:self-center"
                              onClick={() => removeModelMappingRow(rule.rowKey)}
                            >
                              <CloseIcon className="size-3.5" />
                            </Button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {/* 故障转移与熔断策略 */}
                <div
                  data-testid="provider-failover-policy"
                  className="flex flex-col gap-3 rounded-xl bg-canvas/70 p-3.5 dark:bg-page/45"
                >
                  <div className="flex flex-col gap-0.5">
                    <span className="text-body-sm font-semibold text-ink">
                      {t('settings.providers.failoverTitle')}
                    </span>
                    <span className="text-caption leading-4 text-ink-3">
                      {t('settings.providers.failoverHint')}
                    </span>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-caption font-medium text-ink-2">
                      {t('settings.providers.fallbackProviders')}
                    </span>
                    {fallbackCandidates.length === 0 ? (
                      <span className="text-caption text-ink-3" data-testid="provider-fallback-empty">
                        {t('settings.providers.fallbackEmpty')}
                      </span>
                    ) : (
                      <div
                        className="flex flex-wrap items-center gap-x-4 gap-y-2"
                        data-testid="provider-fallback-list"
                      >
                        {fallbackCandidates.map((candidate) => {
                          const orderIdx = editor.fallbackProviderIds.indexOf(candidate.id);
                          const checked = orderIdx >= 0;
                          return (
                            <label
                              key={candidate.id}
                              className="inline-flex cursor-pointer items-center gap-1.5 text-body-sm text-ink"
                            >
                              <Checkbox
                                data-testid={`provider-fallback-${candidate.id}`}
                                checked={checked}
                                onCheckedChange={(val) =>
                                  toggleFallbackProvider(candidate.id, val === true)
                                }
                              />
                              <span>{candidate.name}</span>
                              {checked ? (
                                <span className="rounded bg-accent-tint px-1.5 py-0.5 font-mono text-micro leading-none font-medium text-accent-ink tabular-nums">
                                  #{orderIdx + 1}
                                </span>
                              ) : null}
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="flex flex-col gap-1.5">
                      <span className="text-caption font-medium text-ink-2">
                        {t('settings.providers.cooldownSeconds')}
                      </span>
                      <Input
                        size="sm"
                        type="number"
                        min={5}
                        max={3600}
                        placeholder="60"
                        data-testid="provider-form-cooldown-sec"
                        className="font-mono text-body-sm tabular-nums"
                        value={editor.cooldownSeconds}
                        onChange={(e) => setEditor({ ...editor, cooldownSeconds: e.target.value })}
                      />
                    </label>
                    <label className="flex flex-col gap-1.5">
                      <span className="text-caption font-medium text-ink-2">
                        {t('settings.providers.answerTimeoutMs')}
                      </span>
                      <Input
                        size="sm"
                        type="number"
                        min={1000}
                        max={300000}
                        placeholder="30000"
                        data-testid="provider-form-answer-timeout"
                        className="font-mono text-body-sm tabular-nums"
                        value={editor.answerTimeoutMs}
                        onChange={(e) => setEditor({ ...editor, answerTimeoutMs: e.target.value })}
                      />
                    </label>
                  </div>
                </div>

                <ProviderModelTable
                  editor={editor}
                  batchOpen={batchOpen}
                  setBatchOpen={setBatchOpen}
                  batchText={batchText}
                  setBatchText={setBatchText}
                  pendingFetchId={pendingFetchId}
                  fetchError={fetchError}
                  updateModelRow={updateModelRow}
                  addModelRow={addModelRow}
                  removeModelRow={removeModelRow}
                  applyBatchPaste={applyBatchPaste}
                  triggerFetchModels={triggerFetchModels}
                  hasAnyUrl={hasAnyUrl}
                />

                {/* 默认模型 & 小模型 */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <span className="text-body-sm font-medium text-ink-2">
                      {t('settings.providers.defaultModel')}
                    </span>
                    <Select
                      value={
                        validModelOptions.some((o) => o.id === editor.defaultModel)
                          ? editor.defaultModel
                          : MODEL_UNSET_VALUE
                      }
                      onValueChange={(value) =>
                        setEditor({
                          ...editor,
                          defaultModel: value === MODEL_UNSET_VALUE ? '' : value,
                        })
                      }
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-full"
                        data-testid="provider-default-model"
                        aria-label={t('settings.providers.defaultModel')}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={MODEL_UNSET_VALUE}>
                          {t('settings.providers.modelUnset')}
                        </SelectItem>
                        {validModelOptions.map((opt) => (
                          <SelectItem key={opt.id} value={opt.id}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-body-sm font-medium text-ink-2">
                      {t('settings.providers.smallModel')}
                    </span>
                    <Select
                      value={
                        validModelOptions.some((o) => o.id === editor.smallModel)
                          ? editor.smallModel
                          : MODEL_UNSET_VALUE
                      }
                      onValueChange={(value) =>
                        setEditor({
                          ...editor,
                          smallModel: value === MODEL_UNSET_VALUE ? '' : value,
                        })
                      }
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-full"
                        data-testid="provider-small-model"
                        aria-label={t('settings.providers.smallModel')}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={MODEL_UNSET_VALUE}>
                          {t('settings.providers.modelUnset')}
                        </SelectItem>
                        {validModelOptions.map((opt) => (
                          <SelectItem key={opt.id} value={opt.id}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>
            ) : null}

            {formError ? (
              <div
                className="flex items-center gap-1.5 text-body-sm text-destructive"
                role="alert"
                data-testid="provider-form-error"
              >
                <ErrorIcon className="size-3.5 shrink-0" />
                <span>{formError}</span>
              </div>
            ) : null}
          </div>
        </div>

        <DialogFooter className="shrink-0 flex-wrap items-center gap-2 border-t border-line/60 px-5 py-3 sm:justify-between">
          <span className="inline-flex items-center gap-1.5 text-micro text-ink-3">
            <LockIcon className="size-3 shrink-0" />
            <span>{t('settings.providers.modal.localSecurityHint')}</span>
          </span>

          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="provider-cancel-btn"
              onClick={closeEditor}
            >
              {t('common.cancel')}
            </Button>
            <Button type="button" size="sm" data-testid="provider-save-btn" onClick={saveProvider}>
              {editor.editingId
                ? t('settings.providers.save')
                : t('settings.providers.modal.saveEnable')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
