/**
 * 第三方模型服务商（Coding Plan 编程套餐与自定义网关）配置的校验、归一化与智能体绑定逻辑。
 * 纯函数，便于独立单元测试；API Key 只存 VS Code SecretStorage，绝不进入此处的持久化结构。
 */
import { randomUUID } from 'node:crypto';
import type {
  ConfigSyncConfig,
  ModelOption,
  PrivacyAuditEntry,
  PrivacyMaskingConfig,
  ProviderApiKeySlotConfig,
  ProviderApiKeySlotView,
  ProviderConfig,
  ProviderCooldownStatus,
  ProviderGatewayLogEntry,
  ProviderKeyRotation,
  ProviderModelItem,
  ProviderModelMappingRule,
  ProviderProxyMode,
  ProvidersState,
  ProviderView,
  RoutingDecisionTrace,
  RoutingGroupConfig,
  RoutingGroupMember,
  RoutingGroupView,
  RoutingStrategy,
  SessionRelocationRecord,
  UsageSummaryView,
} from '@harness-deck/shared';

export const PROVIDER_SECRET_PREFIX = 'harnessDeck.provider.apiKey.';
export const PROVIDER_POOL_SECRET_PREFIX = 'harnessDeck.provider.apiKeyPool.';
export const ROUTING_GROUPS_STORAGE_KEY = 'harnessDeck.routingGroups';
export const ROUTING_GROUP_MODEL_PREFIX = 'group/';

export function providerSecretKey(id: string): string {
  return `${PROVIDER_SECRET_PREFIX}${id}`;
}

export function providerPoolSecretKey(providerId: string, keyId: string): string {
  return `${PROVIDER_POOL_SECRET_PREFIX}${providerId}.${keyId}`;
}

/** 生成 API Key 安全脱敏预览（如 `sk-a...9f4a`，绝不暴露完整密钥；<=8 字符返回 `***`）。 */
export function maskApiKeyPreview(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '***';
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function normalizeProviderId(rawId: string): string {
  return rawId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
}

function cleanUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/\/+$/u, '');
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

function cleanModels(raw: unknown): ProviderModelItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ProviderModelItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : undefined;
    const contextWindow =
      typeof obj.contextWindow === 'string' && obj.contextWindow.trim() ? obj.contextWindow.trim() : undefined;
    const maxOutputTokens =
      typeof obj.maxOutputTokens === 'string' && obj.maxOutputTokens.trim() ? obj.maxOutputTokens.trim() : undefined;
    const efforts = Array.isArray(obj.efforts)
      ? [
          ...new Set(
            obj.efforts
              .filter((e): e is string => typeof e === 'string')
              .map((e) => e.trim())
              .filter(Boolean),
          ),
        ]
      : undefined;
    const vision = obj.vision === true ? true : undefined;
    out.push({
      id,
      ...(name ? { name } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
      ...(efforts && efforts.length > 0 ? { efforts } : {}),
      ...(vision ? { vision: true } : {}),
    });
  }
  return out;
}

const MAX_FALLBACK_PROVIDERS = 20;
const MIN_COOLDOWN_SECONDS = 5;
const MAX_COOLDOWN_SECONDS = 3_600;
const MIN_ANSWER_TIMEOUT_MS = 1_000;
const MAX_ANSWER_TIMEOUT_MS = 300_000;
const MAX_MODEL_MAPPING_RULES = 100;
const MAX_KEY_POOL_SLOTS = 32;
const MAX_ROUTING_GROUPS = 64;
const MAX_ROUTING_GROUP_MEMBERS = 32;
const VALID_ROUTING_STRATEGIES = new Set<RoutingStrategy>(['smart', 'order', 'rotate', 'usage', 'pace']);

function cleanProxyMode(raw: unknown): ProviderProxyMode | undefined {
  if (raw === 'direct' || raw === 'custom') return raw;
  return undefined;
}

function cleanProxyUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'socks5:' &&
      parsed.protocol !== 'socks5h:'
    ) {
      return undefined;
    }
    if (!parsed.hostname) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

function cleanPriceRate(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const clamped = Math.max(0, Math.min(100, raw));
  const rounded = Number(clamped.toFixed(4));
  return rounded === 0 ? 0 : rounded;
}

function cleanModelMapping(raw: unknown): ProviderModelMappingRule[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ProviderModelMappingRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const pattern = typeof obj.pattern === 'string' ? obj.pattern.trim() : '';
    const target = typeof obj.target === 'string' ? obj.target.trim() : '';
    if (!pattern || !target || seen.has(pattern)) continue;
    seen.add(pattern);
    out.push({ pattern, target });
    if (out.length >= MAX_MODEL_MAPPING_RULES) break;
  }
  return out;
}

function cleanKeyPool(
  raw: unknown,
  opts?: {
    readonly allowGenerateId?: boolean;
    readonly existingPreviews?: ReadonlyMap<string, string>;
  },
): ProviderApiKeySlotConfig[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ProviderApiKeySlotConfig[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.remove === true) continue;
    const rawId = typeof obj.id === 'string' ? obj.id : '';
    let id = normalizeProviderId(rawId);
    if (!id && opts?.allowGenerateId) {
      id = `key-${randomUUID().slice(0, 8)}`;
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : undefined;
    let maskedPreview =
      typeof obj.maskedPreview === 'string' && obj.maskedPreview.trim() ? obj.maskedPreview.trim() : undefined;
    if (typeof obj.apiKey === 'string') {
      const cleanKey = obj.apiKey.trim();
      maskedPreview = cleanKey ? maskApiKeyPreview(cleanKey) : undefined;
    } else if (!maskedPreview && obj.apiKey === undefined) {
      maskedPreview = opts?.existingPreviews?.get(id);
    }
    const disabled = obj.disabled === true ? true : undefined;
    out.push({
      id,
      ...(label ? { label } : {}),
      ...(maskedPreview ? { maskedPreview } : {}),
      ...(disabled ? { disabled: true } : {}),
    });
    if (out.length >= MAX_KEY_POOL_SLOTS) break;
  }
  return out;
}

function cleanKeyRotation(raw: unknown): ProviderKeyRotation | undefined {
  if (raw === 'rotate' || raw === 'order') return raw;
  return undefined;
}

function cleanStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const clean = entry.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function cleanFallbackProviderIds(raw: unknown, selfId: string): string[] {
  const normalizedSelf = normalizeProviderId(selfId);
  return cleanStringList(raw)
    .filter((entry) => entry !== selfId && normalizeProviderId(entry) !== normalizedSelf)
    .slice(0, MAX_FALLBACK_PROVIDERS);
}

function cleanClampedInt(raw: unknown, min: number, max: number): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  return Math.max(min, Math.min(max, Math.round(raw)));
}

/** 解析设置 `harnessDeck.providers` 中的服务商列表。 */
export function parseProvidersSetting(raw: unknown): ProviderConfig[] {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set<string>();
  const claimedBackends = new Set<string>();
  const claimedAgents = new Set<string>();
  const out: ProviderConfig[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!name) continue;
    const rawId = typeof obj.id === 'string' && obj.id.trim() ? obj.id : name;
    const id = normalizeProviderId(rawId);
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    const presetId = typeof obj.presetId === 'string' && obj.presetId.trim() ? obj.presetId.trim() : undefined;
    const anthropicUrl = cleanUrl(obj.anthropicUrl);
    const openaiChatUrl = cleanUrl(obj.openaiChatUrl);
    const openaiResponsesUrl = cleanUrl(obj.openaiResponsesUrl);
    const geminiUrl = cleanUrl(obj.geminiUrl);
    const convertOpenaiToAnthropic = obj.convertOpenaiToAnthropic === true ? true : undefined;
    const fallbackProviderIds = cleanFallbackProviderIds(obj.fallbackProviderIds, id);
    const cooldownSeconds = cleanClampedInt(obj.cooldownSeconds, MIN_COOLDOWN_SECONDS, MAX_COOLDOWN_SECONDS);
    const answerTimeoutMs = cleanClampedInt(obj.answerTimeoutMs, MIN_ANSWER_TIMEOUT_MS, MAX_ANSWER_TIMEOUT_MS);
    const proxyMode = cleanProxyMode(obj.proxyMode);
    const proxyUrl = cleanProxyUrl(obj.proxyUrl);
    const priceRate = cleanPriceRate(obj.priceRate);
    const modelMapping = cleanModelMapping(obj.modelMapping);
    const keyPool = cleanKeyPool(obj.keyPool);
    const keyRotation = cleanKeyRotation(obj.keyRotation);
    const models = cleanModels(obj.models);

    const rawDefault = typeof obj.defaultModel === 'string' ? obj.defaultModel.trim() : '';
    const defaultModel =
      rawDefault && (models.length === 0 || models.some((m) => m.id === rawDefault))
        ? rawDefault
        : models[0]?.id;

    const rawSmall = typeof obj.smallModel === 'string' ? obj.smallModel.trim() : '';
    const smallModel =
      rawSmall && (models.length === 0 || models.some((m) => m.id === rawSmall))
        ? rawSmall
        : undefined;

    // 同一个智能体同一时间只绑定到一个服务商，避免默认模型与网关地址冲突
    const boundBackendIds = cleanStringList(obj.boundBackendIds).filter((bid) => {
      if (claimedBackends.has(bid)) return false;
      claimedBackends.add(bid);
      return true;
    });
    const boundAgentIds = cleanStringList(obj.boundAgentIds).filter((aid) => {
      if (claimedAgents.has(aid)) return false;
      claimedAgents.add(aid);
      return true;
    });

    out.push({
      id,
      name,
      ...(presetId ? { presetId } : {}),
      ...(anthropicUrl ? { anthropicUrl } : {}),
      ...(openaiChatUrl ? { openaiChatUrl } : {}),
      ...(openaiResponsesUrl ? { openaiResponsesUrl } : {}),
      ...(geminiUrl ? { geminiUrl } : {}),
      ...(convertOpenaiToAnthropic ? { convertOpenaiToAnthropic: true } : {}),
      ...(fallbackProviderIds.length > 0 ? { fallbackProviderIds } : {}),
      ...(cooldownSeconds !== undefined ? { cooldownSeconds } : {}),
      ...(answerTimeoutMs !== undefined ? { answerTimeoutMs } : {}),
      ...(proxyMode ? { proxyMode } : {}),
      ...(proxyUrl ? { proxyUrl } : {}),
      ...(priceRate !== undefined ? { priceRate } : {}),
      ...(modelMapping.length > 0 ? { modelMapping } : {}),
      ...(keyPool.length > 0 ? { keyPool } : {}),
      ...(keyRotation ? { keyRotation } : {}),
      models,
      ...(defaultModel ? { defaultModel } : {}),
      ...(smallModel ? { smallModel } : {}),
      boundBackendIds,
      ...(boundAgentIds.length > 0 ? { boundAgentIds } : {}),
    });
  }
  return out;
}

export interface UpsertProviderKeySlotInput {
  readonly id?: string;
  readonly label?: string;
  readonly maskedPreview?: string;
  readonly apiKey?: string;
  readonly disabled?: boolean;
  readonly remove?: boolean;
}

export interface UpsertProviderInput {
  readonly id?: string;
  readonly name: string;
  readonly presetId?: string;
  readonly anthropicUrl?: string;
  readonly openaiChatUrl?: string;
  readonly openaiResponsesUrl?: string;
  readonly geminiUrl?: string;
  readonly convertOpenaiToAnthropic?: boolean;
  readonly fallbackProviderIds?: readonly string[];
  readonly cooldownSeconds?: number;
  readonly answerTimeoutMs?: number;
  readonly proxyMode?: ProviderProxyMode;
  readonly proxyUrl?: string;
  readonly priceRate?: number;
  readonly modelMapping?: readonly ProviderModelMappingRule[];
  readonly keyPool?: readonly UpsertProviderKeySlotInput[];
  readonly keyRotation?: ProviderKeyRotation;
  readonly models: readonly ProviderModelItem[];
  readonly defaultModel?: string;
  readonly smallModel?: string;
  readonly boundBackendIds: readonly string[];
  readonly boundAgentIds?: readonly string[];
}

/** 新增或更新一项服务商配置；其绑定的智能体自动从其他服务商解绑。 */
export function upsertProviderSetting(
  existing: readonly ProviderConfig[],
  input: UpsertProviderInput,
): { readonly providers: ProviderConfig[]; readonly provider: ProviderConfig } {
  const name = input.name.trim();
  const requestedId = input.id?.trim() ? normalizeProviderId(input.id) : '';
  let id = requestedId || normalizeProviderId(name) || `provider-${randomUUID().slice(0, 8)}`;
  if (!input.id?.trim() && existing.some((p) => p.id === id)) {
    let suffix = 2;
    while (existing.some((p) => p.id === `${id}-${suffix}`)) suffix++;
    id = `${id}-${suffix}`;
  }

  const anthropicUrl = cleanUrl(input.anthropicUrl);
  const openaiChatUrl = cleanUrl(input.openaiChatUrl);
  const openaiResponsesUrl = cleanUrl(input.openaiResponsesUrl);
  const geminiUrl = cleanUrl(input.geminiUrl);
  const fallbackProviderIds = cleanFallbackProviderIds(input.fallbackProviderIds, id);
  const cooldownSeconds = cleanClampedInt(input.cooldownSeconds, MIN_COOLDOWN_SECONDS, MAX_COOLDOWN_SECONDS);
  const answerTimeoutMs = cleanClampedInt(input.answerTimeoutMs, MIN_ANSWER_TIMEOUT_MS, MAX_ANSWER_TIMEOUT_MS);
  const proxyMode = cleanProxyMode(input.proxyMode);
  const proxyUrl = cleanProxyUrl(input.proxyUrl);
  const priceRate = cleanPriceRate(input.priceRate);
  const modelMapping = cleanModelMapping(input.modelMapping);
  const prevProvider = existing.find((p) => p.id === id);
  const existingPreviews = new Map<string, string>();
  for (const slot of prevProvider?.keyPool ?? []) {
    if (slot.maskedPreview) existingPreviews.set(slot.id, slot.maskedPreview);
  }
  const keyPool =
    input.keyPool === undefined
      ? (prevProvider?.keyPool ? [...prevProvider.keyPool] : [])
      : cleanKeyPool(input.keyPool, { allowGenerateId: true, existingPreviews });
  const keyRotation = cleanKeyRotation(input.keyRotation);
  const models = cleanModels(input.models);

  const rawDefault = input.defaultModel?.trim() ?? '';
  const defaultModel =
    rawDefault && (models.length === 0 || models.some((m) => m.id === rawDefault))
      ? rawDefault
      : models[0]?.id;
  const rawSmall = input.smallModel?.trim() ?? '';
  const smallModel =
    rawSmall && (models.length === 0 || models.some((m) => m.id === rawSmall))
      ? rawSmall
      : undefined;

  const boundBackendIds = cleanStringList(input.boundBackendIds);
  const boundAgentIds = cleanStringList(input.boundAgentIds ?? []);
  const claimedBackends = new Set(boundBackendIds);
  const claimedAgents = new Set(boundAgentIds);

  const provider: ProviderConfig = {
    id,
    name,
    ...(input.presetId?.trim() ? { presetId: input.presetId.trim() } : {}),
    ...(anthropicUrl ? { anthropicUrl } : {}),
    ...(openaiChatUrl ? { openaiChatUrl } : {}),
    ...(openaiResponsesUrl ? { openaiResponsesUrl } : {}),
    ...(geminiUrl ? { geminiUrl } : {}),
    ...(input.convertOpenaiToAnthropic === true ? { convertOpenaiToAnthropic: true } : {}),
    ...(fallbackProviderIds.length > 0 ? { fallbackProviderIds } : {}),
    ...(cooldownSeconds !== undefined ? { cooldownSeconds } : {}),
    ...(answerTimeoutMs !== undefined ? { answerTimeoutMs } : {}),
    ...(proxyMode ? { proxyMode } : {}),
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(priceRate !== undefined ? { priceRate } : {}),
    ...(modelMapping.length > 0 ? { modelMapping } : {}),
    ...(keyPool.length > 0 ? { keyPool } : {}),
    ...(keyRotation ? { keyRotation } : {}),
    models,
    ...(defaultModel ? { defaultModel } : {}),
    ...(smallModel ? { smallModel } : {}),
    boundBackendIds,
    ...(boundAgentIds.length > 0 ? { boundAgentIds } : {}),
  };

  let replaced = false;
  const next = existing.map((item) => {
    if (item.id === id) {
      replaced = true;
      return provider;
    }
    const filteredBackends = item.boundBackendIds.filter((b) => !claimedBackends.has(b));
    const filteredAgents = (item.boundAgentIds ?? []).filter((a) => !claimedAgents.has(a));
    const { boundAgentIds: _oldAgents, ...rest } = item;
    return {
      ...rest,
      boundBackendIds: filteredBackends,
      ...(filteredAgents.length > 0 ? { boundAgentIds: filteredAgents } : {}),
    };
  });

  return {
    providers: replaced ? next : [...next, provider],
    provider,
  };
}

/** 删除指定 id 的服务商，同时清理其他服务商故障转移列表中对该 id 的悬空引用。 */
export function deleteProviderSetting(existing: readonly ProviderConfig[], id: string): ProviderConfig[] {
  const target = normalizeProviderId(id);
  return existing
    .filter((p) => p.id !== target && p.id !== id)
    .map((p) => {
      if (!p.fallbackProviderIds?.length) return p;
      const remaining = p.fallbackProviderIds.filter((fid) => fid !== target && fid !== id);
      if (remaining.length === p.fallbackProviderIds.length) return p;
      const { fallbackProviderIds: _oldFallbacks, ...rest } = p;
      return remaining.length > 0 ? { ...rest, fallbackProviderIds: remaining } : rest;
    });
}

/** 仅调整某个服务商绑定的智能体列表。 */
export function bindProviderSetting(
  existing: readonly ProviderConfig[],
  id: string,
  boundBackendIds: readonly string[],
  boundAgentIds?: readonly string[],
): ProviderConfig[] {
  const target = existing.find((p) => p.id === id || p.id === normalizeProviderId(id));
  if (!target) return [...existing];
  return upsertProviderSetting(existing, {
    ...target,
    boundBackendIds,
    boundAgentIds: boundAgentIds ?? target.boundAgentIds ?? [],
  }).providers;
}

/** 查找某个底层智能体当前绑定的服务商（兼容旧配置中绑定的 `oh-my-pi`）。 */
export function providerForBackend(
  providers: readonly ProviderConfig[],
  backendId: string,
): ProviderConfig | undefined {
  return providers.find(
    (p) =>
      p.boundBackendIds.includes(backendId) ||
      (backendId === 'pi' && p.boundBackendIds.includes('oh-my-pi')),
  );
}

export interface BuildProvidersStateOptions {
  readonly protocolGatewayEnabled?: boolean;
  readonly protocolGatewayOrigin?: string;
  readonly gatewayLogs?: readonly ProviderGatewayLogEntry[];
  readonly streamContinuationEnabled?: boolean;
  readonly privacyMasking?: PrivacyMaskingConfig;
  readonly privacyAudit?: readonly PrivacyAuditEntry[];
  readonly routingGroups?: readonly RoutingGroupView[];
  readonly recentRoutingDecisions?: readonly RoutingDecisionTrace[];
  readonly keyPoolViewsByProvider?: ReadonlyMap<string, readonly ProviderApiKeySlotView[]>;
  readonly cooldowns?: readonly ProviderCooldownStatus[];
  readonly usageSummary?: UsageSummaryView;
  readonly configSync?: ConfigSyncConfig;
  readonly relocationHistory?: readonly SessionRelocationRecord[];
}

/** 构造下发给 Webview 的 ProvidersState（带布尔 hasApiKey，不暴露密钥内容）。 */
export function buildProvidersState(
  providers: readonly ProviderConfig[],
  hasKeyIds: ReadonlySet<string>,
  options?: BuildProvidersStateOptions,
): ProvidersState {
  const items: ProviderView[] = providers.map((p) => {
    const keyPoolViews = options?.keyPoolViewsByProvider?.get(p.id);
    const activeKeyCount = keyPoolViews
      ? keyPoolViews.filter((slot) => !slot.disabled && slot.hasSecret).length
      : 0;
    return {
      ...p,
      hasApiKey: hasKeyIds.has(p.id) || activeKeyCount > 0,
      ...(keyPoolViews ? { keyPoolViews, activeKeyCount } : {}),
    };
  });
  return {
    items,
    protocolGatewayEnabled: options?.protocolGatewayEnabled === true,
    ...(options?.protocolGatewayOrigin ? { protocolGatewayOrigin: options.protocolGatewayOrigin } : {}),
    ...(options?.gatewayLogs ? { gatewayLogs: options.gatewayLogs } : {}),
    ...(options?.streamContinuationEnabled !== undefined
      ? { streamContinuationEnabled: options.streamContinuationEnabled }
      : {}),
    ...(options?.privacyMasking ? { privacyMasking: options.privacyMasking } : {}),
    ...(options?.privacyAudit ? { privacyAudit: options.privacyAudit } : {}),
    ...(options?.routingGroups ? { routingGroups: options.routingGroups } : {}),
    ...(options?.recentRoutingDecisions ? { recentRoutingDecisions: options.recentRoutingDecisions } : {}),
    ...(options?.cooldowns ? { cooldowns: options.cooldowns } : {}),
    ...(options?.usageSummary ? { usageSummary: options.usageSummary } : {}),
    ...(options?.configSync ? { configSync: options.configSync } : {}),
    ...(options?.relocationHistory ? { relocationHistory: options.relocationHistory } : {}),
  };
}

/** 把服务商配置的模型列表转为统一的 ModelOption[]（供对话模型选择器与智能体表单复用）。 */
export function providerModelOptions(provider: ProviderConfig): ModelOption[] {
  return provider.models.map((m) => {
    const efforts = (m.efforts ?? []).map((e) => ({ id: e, name: e }));
    return {
      provider: provider.id,
      model: m.id,
      name: m.name || m.id,
      group: provider.name,
      efforts,
      ...(efforts[0] ? { defaultEffort: efforts[0].id } : {}),
    };
  });
}

// ────────────────────────────────────────────────────────────
// 命名路由组（虚拟模型 `group/<id>`）纯配置存储工具
// ────────────────────────────────────────────────────────────

export function parseRoutingGroupIdFromModel(model: string | undefined): string | undefined {
  if (typeof model !== 'string') return undefined;
  const trimmed = model.trim();
  if (!trimmed.startsWith(ROUTING_GROUP_MODEL_PREFIX)) return undefined;
  const rawId = trimmed.slice(ROUTING_GROUP_MODEL_PREFIX.length).trim();
  const normalized = normalizeProviderId(rawId);
  return normalized || undefined;
}

export function isRoutingGroupModelId(model: string | undefined): boolean {
  return parseRoutingGroupIdFromModel(model) !== undefined;
}

function cleanRoutingStrategy(raw: unknown): RoutingStrategy {
  if (typeof raw === 'string' && VALID_ROUTING_STRATEGIES.has(raw as RoutingStrategy)) {
    return raw as RoutingStrategy;
  }
  return 'smart';
}

function cleanMemberWeight(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  const clamped = Math.max(0.1, Math.min(100, raw));
  return Number(clamped.toFixed(2));
}

function cleanRoutingGroupMembers(raw: unknown): RoutingGroupMember[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: RoutingGroupMember[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const providerId = typeof obj.providerId === 'string' ? normalizeProviderId(obj.providerId) : '';
    const model = typeof obj.model === 'string' ? obj.model.trim() : '';
    if (!providerId || !model) continue;
    const rawId =
      typeof obj.id === 'string' && obj.id.trim()
        ? normalizeProviderId(obj.id)
        : normalizeProviderId(`${providerId}-${model}`) || `member-${i + 1}`;
    let id = rawId;
    if (!id) continue;
    if (seen.has(id)) {
      if (typeof obj.id === 'string' && obj.id.trim()) continue;
      let suffix = 2;
      while (seen.has(`${id}-${suffix}`)) suffix++;
      id = `${id}-${suffix}`;
    }
    seen.add(id);
    const weight = cleanMemberWeight(obj.weight);
    const disabled = obj.disabled === true ? true : undefined;
    out.push({
      id,
      providerId,
      model,
      ...(weight !== undefined ? { weight } : {}),
      ...(disabled ? { disabled: true } : {}),
    });
    if (out.length >= MAX_ROUTING_GROUP_MEMBERS) break;
  }
  return out;
}

/** 解析持久化的命名路由组列表（去重、归一化 ID、校验策略与成员字段）。 */
export function parseRoutingGroupsSetting(raw: unknown): RoutingGroupConfig[] {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set<string>();
  const out: RoutingGroupConfig[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!name) continue;
    const rawId = typeof obj.id === 'string' && obj.id.trim() ? obj.id : name;
    const id = normalizeProviderId(rawId);
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const strategy = cleanRoutingStrategy(obj.strategy);
    const cacheSticky = obj.cacheSticky === false ? false : true;
    const members = cleanRoutingGroupMembers(obj.members);
    const description =
      typeof obj.description === 'string' && obj.description.trim() ? obj.description.trim() : undefined;
    out.push({
      id,
      name,
      strategy,
      cacheSticky,
      members,
      ...(description ? { description } : {}),
    });
    if (out.length >= MAX_ROUTING_GROUPS) break;
  }
  return out;
}

export interface UpsertRoutingGroupMemberInput {
  readonly id?: string;
  readonly providerId: string;
  readonly model: string;
  readonly weight?: number;
  readonly disabled?: boolean;
}

export interface UpsertRoutingGroupInput {
  readonly id?: string;
  readonly name: string;
  readonly strategy?: RoutingStrategy;
  readonly cacheSticky?: boolean;
  readonly members: readonly UpsertRoutingGroupMemberInput[];
  readonly description?: string;
}

/** 新增或更新一个命名路由组配置。 */
export function upsertRoutingGroupSetting(
  existing: readonly RoutingGroupConfig[],
  input: UpsertRoutingGroupInput,
): { readonly groups: RoutingGroupConfig[]; readonly group: RoutingGroupConfig } {
  const name = input.name.trim();
  const requestedId = input.id?.trim() ? normalizeProviderId(input.id) : '';
  let id = requestedId || normalizeProviderId(name) || `group-${randomUUID().slice(0, 8)}`;
  if (!input.id?.trim() && existing.some((g) => g.id === id)) {
    let suffix = 2;
    while (existing.some((g) => g.id === `${id}-${suffix}`)) suffix++;
    id = `${id}-${suffix}`;
  }

  const strategy = cleanRoutingStrategy(input.strategy);
  const cacheSticky = input.cacheSticky === false ? false : true;
  const members = cleanRoutingGroupMembers(input.members);
  const description = input.description?.trim() ? input.description.trim() : undefined;

  const group: RoutingGroupConfig = {
    id,
    name,
    strategy,
    cacheSticky,
    members,
    ...(description ? { description } : {}),
  };

  let replaced = false;
  const next = existing.map((item) => {
    if (item.id === id) {
      replaced = true;
      return group;
    }
    return item;
  });

  return {
    groups: replaced ? next : [...next, group],
    group,
  };
}

/** 删除指定 id 的命名路由组。 */
export function deleteRoutingGroupSetting(existing: readonly RoutingGroupConfig[], id: string): RoutingGroupConfig[] {
  const target = normalizeProviderId(id);
  return existing.filter((g) => g.id !== target && g.id !== id);
}

/** 删除某个服务商时，同步清理所有路由组中引用该服务商的成员条目。 */
export function pruneProviderFromRoutingGroups(
  existing: readonly RoutingGroupConfig[],
  providerId: string,
): RoutingGroupConfig[] {
  const target = normalizeProviderId(providerId);
  return existing.map((group) => {
    const remaining = group.members.filter((m) => m.providerId !== target && m.providerId !== providerId);
    if (remaining.length === group.members.length) return group;
    return {
      ...group,
      members: remaining,
    };
  });
}

/** 将命名路由组列表转换为统一的虚拟模型选项（`group/<id>`）。 */
export function routingGroupModelOptions(
  groups: readonly RoutingGroupConfig[],
  groupLabel?: string,
): ModelOption[] {
  return groups.map((g) => ({
    provider: 'group',
    model: `${ROUTING_GROUP_MODEL_PREFIX}${g.id}`,
    name: g.name,
    group: groupLabel ?? 'Routing Groups',
    efforts: [],
  }));
}
