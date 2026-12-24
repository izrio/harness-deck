import {
  type ProviderApiKeySlotConfig,
  type ProviderApiKeySlotView,
  type ProviderKeyRotation,
  type ProviderModelItem,
  type ProviderPreset,
  type ProviderProxyMode,
  type ProviderView,
} from '@harness-deck/shared';

export interface EditableModelRow {
  readonly rowKey: number;
  readonly id: string;
  readonly name: string;
  readonly contextWindow: string;
  readonly maxOutputTokens: string;
  readonly effortsText: string;
  readonly vision: boolean;
}

export interface EditableModelMappingRow {
  readonly rowKey: number;
  readonly pattern: string;
  readonly target: string;
}

export interface EditableKeyPoolRow {
  readonly rowKey: number;
  readonly id?: string;
  readonly label: string;
  readonly apiKey: string;
  readonly maskedPreview?: string;
  readonly hasSecret: boolean;
  readonly disabled: boolean;
  readonly cooldownUntil?: number;
  readonly cooldownReason?: string;
}

export interface ProviderEditorState {
  readonly editingId?: string;
  readonly presetId: string;
  readonly name: string;
  readonly apiKey: string;
  readonly hasSavedApiKey: boolean;
  readonly clearApiKey: boolean;
  readonly anthropicUrl: string;
  readonly openaiChatUrl: string;
  readonly openaiResponsesUrl: string;
  readonly geminiUrl: string;
  readonly convertOpenaiToAnthropic: boolean;
  readonly fallbackProviderIds: readonly string[];
  readonly cooldownSeconds: string;
  readonly answerTimeoutMs: string;
  readonly proxyMode: ProviderProxyMode;
  readonly proxyUrl: string;
  readonly priceRate: string;
  readonly modelMapping: readonly EditableModelMappingRow[];
  readonly keyRotation: ProviderKeyRotation;
  readonly keyPool: readonly EditableKeyPoolRow[];
  readonly removedKeyPoolIds: readonly string[];
  readonly models: readonly EditableModelRow[];
  readonly defaultModel: string;
  readonly smallModel: string;
  readonly boundBackendIds: readonly string[];
  readonly boundAgentIds: readonly string[];
}

export let rowSeq = 1;

export function nextRowKey(): number {
  return rowSeq++;
}

export function emptyModelRow(): EditableModelRow {
  return {
    rowKey: nextRowKey(),
    id: '',
    name: '',
    contextWindow: '',
    maxOutputTokens: '',
    effortsText: '',
    vision: false,
  };
}

export function emptyModelMappingRow(): EditableModelMappingRow {
  return {
    rowKey: nextRowKey(),
    pattern: '',
    target: '',
  };
}

export function emptyKeyPoolRow(): EditableKeyPoolRow {
  return {
    rowKey: nextRowKey(),
    label: '',
    apiKey: '',
    hasSecret: false,
    disabled: false,
  };
}

export function toEditableRow(item: ProviderModelItem): EditableModelRow {
  return {
    rowKey: nextRowKey(),
    id: item.id,
    name: item.name ?? '',
    contextWindow: item.contextWindow ?? '',
    maxOutputTokens: item.maxOutputTokens ?? '',
    effortsText: (item.efforts ?? []).join(', '),
    vision: item.vision === true,
  };
}

export function editorFromPreset(preset: ProviderPreset, locale: 'zh' | 'en', prev?: ProviderEditorState): ProviderEditorState {
  const rows = preset.models.length > 0 ? preset.models.map(toEditableRow) : [emptyModelRow()];
  const presetName = preset.id === 'custom' ? '' : locale === 'zh' ? preset.nameZh : preset.nameEn;
  return {
    editingId: prev?.editingId,
    presetId: preset.id,
    name: presetName,
    apiKey: prev?.apiKey ?? '',
    hasSavedApiKey: prev?.hasSavedApiKey ?? false,
    clearApiKey: prev?.clearApiKey ?? false,
    anthropicUrl: preset.anthropicUrl ?? '',
    openaiChatUrl: preset.openaiChatUrl ?? '',
    openaiResponsesUrl: preset.openaiResponsesUrl ?? '',
    geminiUrl: preset.geminiUrl ?? '',
    convertOpenaiToAnthropic: prev?.convertOpenaiToAnthropic ?? false,
    fallbackProviderIds: prev?.fallbackProviderIds ?? [],
    cooldownSeconds: prev?.cooldownSeconds ?? '',
    answerTimeoutMs: prev?.answerTimeoutMs ?? '',
    proxyMode: prev?.proxyMode ?? 'follow',
    proxyUrl: prev?.proxyUrl ?? '',
    priceRate: prev?.priceRate ?? '',
    modelMapping: prev?.modelMapping ?? [],
    keyRotation: prev?.keyRotation ?? 'rotate',
    keyPool: prev?.keyPool ?? [],
    removedKeyPoolIds: prev?.removedKeyPoolIds ?? [],
    models: rows,
    defaultModel: preset.defaultModel ?? preset.models[0]?.id ?? '',
    smallModel: preset.smallModel ?? preset.defaultModel ?? preset.models[0]?.id ?? '',
    boundBackendIds: prev?.boundBackendIds ?? [],
    boundAgentIds: prev?.boundAgentIds ?? [],
  };
}

export function editorFromProvider(provider: ProviderView): ProviderEditorState {
  const rows = provider.models.length > 0 ? provider.models.map(toEditableRow) : [emptyModelRow()];
  return {
    editingId: provider.id,
    presetId: provider.presetId ?? 'custom',
    name: provider.name,
    apiKey: '',
    hasSavedApiKey: provider.hasApiKey,
    clearApiKey: false,
    anthropicUrl: provider.anthropicUrl ?? '',
    openaiChatUrl: provider.openaiChatUrl ?? '',
    openaiResponsesUrl: provider.openaiResponsesUrl ?? '',
    geminiUrl: provider.geminiUrl ?? '',
    convertOpenaiToAnthropic: provider.convertOpenaiToAnthropic === true,
    fallbackProviderIds: [...(provider.fallbackProviderIds ?? [])],
    cooldownSeconds: provider.cooldownSeconds !== undefined ? String(provider.cooldownSeconds) : '',
    answerTimeoutMs: provider.answerTimeoutMs !== undefined ? String(provider.answerTimeoutMs) : '',
    proxyMode: provider.proxyMode ?? 'follow',
    proxyUrl: provider.proxyUrl ?? '',
    priceRate: provider.priceRate !== undefined ? String(provider.priceRate) : '',
    modelMapping: (provider.modelMapping ?? []).map((rule) => ({
      rowKey: nextRowKey(),
      pattern: rule.pattern,
      target: rule.target,
    })),
    keyRotation: provider.keyRotation ?? 'rotate',
    keyPool: (provider.keyPoolViews ?? provider.keyPool ?? []).map(
      (slot: ProviderApiKeySlotConfig | ProviderApiKeySlotView): EditableKeyPoolRow => {
        const hasSecret = 'hasSecret' in slot ? slot.hasSecret : Boolean(slot.maskedPreview);
        const cooldownUntil = 'cooldownUntil' in slot ? slot.cooldownUntil : undefined;
        const cooldownReason = 'cooldownReason' in slot ? slot.cooldownReason : undefined;
        return {
          rowKey: nextRowKey(),
          id: slot.id,
          label: slot.label ?? '',
          apiKey: '',
          ...(slot.maskedPreview ? { maskedPreview: slot.maskedPreview } : {}),
          hasSecret,
          disabled: slot.disabled === true,
          ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
          ...(cooldownReason ? { cooldownReason } : {}),
        };
      },
    ),
    removedKeyPoolIds: [],
    models: rows,
    defaultModel: provider.defaultModel ?? '',
    smallModel: provider.smallModel ?? '',
    boundBackendIds: [...provider.boundBackendIds],
    boundAgentIds: [...(provider.boundAgentIds ?? [])],
  };
}
