import { PROVIDER_PRESETS, backendProtocolCapability, isProviderReadyForBackend, type AgentProfile, type BackendView, type ProviderPreset, type ProviderProtocol, type ProviderView } from '@harness-deck/shared';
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
import { cn } from '../../../lib/utils.ts';
import { ChevronDownIcon, ChevronRightIcon } from '../../icons.tsx';
import { AgentMultiSelect, type AgentMultiSelectOption } from '../AgentMultiSelect.tsx';
import { ProviderModelTable } from './ProviderModelTable.tsx';
import { ProviderVendorIcon } from './ProviderVendorIcon.tsx';
import type { Dispatch, SetStateAction } from 'react';
import type { EditableModelRow, ProviderEditorState } from './providerEditor.ts';
import { useT, type MessageKey } from '../../../i18n.ts';

const MODEL_UNSET_VALUE = '__unset__';

export function ProviderEditorForm({ locale, protocolGatewayEnabled, backends, workbenchAgents, allProviders, editor, setEditor, detailsOpen, setDetailsOpen, batchOpen, setBatchOpen, batchText, setBatchText, formError, pendingFetchId, fetchError, boundOwnerByBackend, boundOwnerByWbAgent, closeEditor, selectPreset, updateModelRow, addModelRow, removeModelRow, applyBatchPaste, triggerFetchModels, toggleBackendBind, toggleWbAgentBind, saveProvider, validModelOptions, hasAnyUrl }: { locale: 'zh' | 'en'; protocolGatewayEnabled: boolean; backends: readonly BackendView[]; workbenchAgents: readonly AgentProfile[]; allProviders: readonly ProviderView[]; editor: ProviderEditorState; setEditor: Dispatch<SetStateAction<ProviderEditorState | undefined>>; detailsOpen: boolean; setDetailsOpen: Dispatch<SetStateAction<boolean>>; batchOpen: boolean; setBatchOpen: Dispatch<SetStateAction<boolean>>; batchText: string; setBatchText: (text: string) => void; formError: string | undefined; pendingFetchId: number | undefined; fetchError: string | undefined; boundOwnerByBackend: ReadonlyMap<string, ProviderView>; boundOwnerByWbAgent: ReadonlyMap<string, ProviderView>; closeEditor: () => void; selectPreset: (preset: ProviderPreset) => void; updateModelRow: (rowKey: number, patch: Partial<EditableModelRow>) => void; addModelRow: () => void; removeModelRow: (rowKey: number) => void; applyBatchPaste: () => void; triggerFetchModels: () => void; toggleBackendBind: (backendId: string, checked: boolean) => void; toggleWbAgentBind: (agentId: string, checked: boolean) => void; saveProvider: () => void; validModelOptions: readonly { readonly id: string; readonly label: string }[]; hasAnyUrl: boolean }) {
  const t = useT();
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
  const gatewayOpts = {
    protocolGatewayEnabled: protocolGatewayEnabled || editor.convertOpenaiToAnthropic,
  };
  const protocolLabel = (p: ProviderProtocol) => t(`settings.providers.protocol.${p}` as MessageKey);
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

  return (
    <Dialog open onOpenChange={(open) => !open && closeEditor()}>
      <DialogContent
        data-testid="provider-editor"
        className="flex max-h-[86vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
      >
        <DialogHeader className="shrink-0 border-b border-line/60 px-5 py-4">
          <DialogTitle className="flex items-center gap-2.5 text-heading">
            <ProviderVendorIcon
              presetId={editor.presetId}
              name={editor.name}
              defaultModel={editor.defaultModel}
              size="sm"
            />
            <span>{titleText}</span>
          </DialogTitle>
          <DialogDescription className="sr-only">{titleText}</DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-5 py-4">
          {/* 预设卡片网格（展示各厂商图标） */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" data-testid="provider-presets">
            {PROVIDER_PRESETS.map((preset) => {
              const selected = editor.presetId === preset.id;
              const title = locale === 'zh' ? preset.nameZh : preset.nameEn;
              const desc = locale === 'zh' ? preset.descZh : preset.descEn;
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`provider-preset-${preset.id}`}
                  onClick={() => selectPreset(preset)}
                  className={cn(
                    'flex items-start gap-2.5 rounded-xl px-3 py-2.5 text-left transition-all duration-150',
                    selected
                      ? 'bg-field/85 ring-2 ring-brand dark:bg-surface'
                      : 'bg-field/45 hover:bg-field/80 dark:bg-surface/55 dark:hover:bg-surface/85',
                  )}
                >
                  <ProviderVendorIcon presetId={preset.id} name={title} size="sm" className="mt-0.5" />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-body-sm font-semibold text-ink">{title}</span>
                      {!preset.verified ? (
                        <span className="ml-auto shrink-0 text-micro text-ink-3">
                          {t('settings.providers.presetUnverifiedBadge')}
                        </span>
                      ) : null}
                    </div>
                    <span className="line-clamp-1 text-caption text-ink-3">{desc}</span>
                  </div>
                </button>
              );
            })}
          </div>

        {/* 名称 & API Key */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5">
            <span className="text-body-sm font-medium text-ink-2">{t('settings.providers.name')}</span>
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
              <span className="text-body-sm font-medium text-ink-2">{t('settings.providers.apiKey')}</span>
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
            <Input
              size="sm"
              type="password"
              autoComplete="off"
              data-testid="provider-form-apikey"
              value={editor.apiKey}
              placeholder={
                editor.clearApiKey
                  ? t('settings.providers.apiKeyWillClear')
                  : editor.hasSavedApiKey
                    ? t('settings.providers.apiKeySavedPlaceholder')
                    : t('settings.providers.apiKeyPlaceholder')
              }
              onChange={(e) => setEditor({ ...editor, apiKey: e.target.value, clearApiKey: false })}
            />
          </div>
        </div>

        {/* 折叠区：配置模型与连接地址 */}
        <div className="flex flex-col gap-3.5">
          <button
            type="button"
            data-testid="provider-config-toggle"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((v) => !v)}
            className="flex w-fit items-center gap-1.5 text-body-sm font-semibold text-ink hover:text-accent-ink"
          >
            {detailsOpen ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
            <span>{t('settings.providers.sectionToggle')}</span>
          </button>

          {detailsOpen ? (
            <div className="flex flex-col gap-4" data-testid="provider-config-section">
              {/* 协议地址 */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1.5">
                  <span className="text-caption font-medium text-ink-2">{t('settings.providers.urlAnthropic')}</span>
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
                  <span className="text-caption font-medium text-ink-2">{t('settings.providers.urlOpenaiChat')}</span>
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
                    onChange={(e) => setEditor({ ...editor, openaiResponsesUrl: e.target.value })}
                  />
                </label>
                <label className="flex flex-col gap-1.5">
                  <span className="text-caption font-medium text-ink-2">{t('settings.providers.geminiUrl')}</span>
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

              {editor.openaiChatUrl.trim() || editor.openaiResponsesUrl.trim() || editor.geminiUrl.trim() ? (
                <div className="rounded-xl bg-canvas/70 px-3 py-2.5 dark:bg-page/45">
                  <label className="inline-flex cursor-pointer items-center gap-2 text-body-sm font-medium text-ink">
                    <Checkbox
                      data-testid="provider-convert-openai"
                      checked={editor.convertOpenaiToAnthropic}
                      onCheckedChange={(val) => setEditor({ ...editor, convertOpenaiToAnthropic: val === true })}
                    />
                    <span>{t('settings.providers.convertOpenaiLabel')}</span>
                  </label>
                </div>
              ) : null}

              {/* 故障转移与熔断策略 */}
              <div
                data-testid="provider-failover-policy"
                className="flex flex-col gap-3 rounded-xl bg-canvas/70 p-3.5 dark:bg-page/45"
              >
                <div className="flex flex-col gap-0.5">
                  <span className="text-body-sm font-semibold text-ink">{t('settings.providers.failoverTitle')}</span>
                  <span className="text-caption leading-4 text-ink-3">{t('settings.providers.failoverHint')}</span>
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
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-2" data-testid="provider-fallback-list">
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
                              onCheckedChange={(val) => toggleFallbackProvider(candidate.id, val === true)}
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

              <ProviderModelTable editor={editor} batchOpen={batchOpen} setBatchOpen={setBatchOpen} batchText={batchText} setBatchText={setBatchText} pendingFetchId={pendingFetchId} fetchError={fetchError} updateModelRow={updateModelRow} addModelRow={addModelRow} removeModelRow={removeModelRow} applyBatchPaste={applyBatchPaste} triggerFetchModels={triggerFetchModels} hasAnyUrl={hasAnyUrl} />

              {/* 默认模型 & 小模型 */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <span className="text-body-sm font-medium text-ink-2">
                    {t('settings.providers.defaultModel')}
                  </span>
                  <Select
                    value={editor.defaultModel || MODEL_UNSET_VALUE}
                    onValueChange={(value) =>
                      setEditor({ ...editor, defaultModel: value === MODEL_UNSET_VALUE ? '' : value })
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
                      <SelectItem value={MODEL_UNSET_VALUE}>{t('settings.providers.modelUnset')}</SelectItem>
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
                    value={editor.smallModel || MODEL_UNSET_VALUE}
                    onValueChange={(value) =>
                      setEditor({ ...editor, smallModel: value === MODEL_UNSET_VALUE ? '' : value })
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
                      <SelectItem value={MODEL_UNSET_VALUE}>{t('settings.providers.modelUnset')}</SelectItem>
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
        </div>

        {/* 给哪些 Agent 用 */}
        <div className="flex flex-col gap-2.5">
          <span className="text-body-sm font-semibold text-ink">{t('settings.providers.bindTitle')}</span>

          <AgentMultiSelect
            agents={backendOptions}
            value={readyBoundBackendIds}
            variant="icon"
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

          {workbenchAgents.length > 0 ? (
            <div className="mt-1 flex flex-col gap-2 rounded-xl bg-canvas/70 p-3 dark:bg-page/45">
              <span className="text-caption font-medium text-ink-2">
                {t('settings.providers.bindWorkbenchAgents')}
              </span>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5" data-testid="provider-bind-wb-agents">
                {workbenchAgents.map((agent) => {
                  const checked = editor.boundAgentIds.includes(agent.id);
                  const owner = boundOwnerByWbAgent.get(agent.id);
                  const ownedByOther = owner && owner.id !== editor.editingId;
                  return (
                    <label key={agent.id} className="inline-flex cursor-pointer items-center gap-1.5 text-body-sm text-ink">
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

        {formError ? (
          <div className="text-body-sm text-destructive" role="alert" data-testid="provider-form-error">
            {formError}
          </div>
        ) : null}
        </div>

        <DialogFooter className="shrink-0 border-t border-line/60 px-5 py-3">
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
            {t('settings.providers.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
