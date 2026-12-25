/**
 * 一键场景方案（Scene Profile）纯逻辑存储层。
 *
 * 将多个底层智能体的渠道路由（官方账号 / 第三方服务商）、模型、推理强度与可选端侧隐私脱敏开关
 * 打包为可一键原子切换并支持回退（`previousProfileId`）的持久化场景方案。
 * 所有存储数据均为非敏感配置引用，绝不包含 API Key 或账号凭据。
 */
import { randomUUID } from 'node:crypto';
import type {
  BackendChannelBinding,
  SceneProfile,
  SceneProfileBackendEntry,
  SceneProfilesState,
} from '@harness-deck/shared';

export const SCENE_PROFILES_STORAGE_KEY = 'harnessDeck.sceneProfiles';
export const MAX_SCENE_PROFILES = 24;
export const MAX_SCENE_PROFILE_ENTRIES = 64;

export type SceneProfileIcon = NonNullable<SceneProfile['icon']>;

export const SCENE_PROFILE_ICONS: readonly SceneProfileIcon[] = [
  'bolt',
  'wallet',
  'layers',
  'shield',
  'sparkles',
];

const SCENE_PROFILE_ICON_SET: ReadonlySet<string> = new Set(SCENE_PROFILE_ICONS);

export interface UpsertSceneProfileInput {
  readonly id?: string;
  readonly name: string;
  readonly description?: string;
  readonly icon?: SceneProfileIcon;
  readonly entries: readonly SceneProfileBackendEntry[];
  /** `boolean` 显式设置开关；`null` 清除该字段（切方案时保持现状）；`undefined` 更新时保留原值、新建时置空。 */
  readonly privacyMaskingEnabled?: boolean | null;
}

export interface PruneSceneProfileReferencesOptions {
  readonly deletedProviderId?: string;
  readonly deletedAccountId?: string;
}

export function normalizeSceneProfileId(rawId: string): string {
  return rawId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 80);
}

function cleanIcon(raw: unknown): SceneProfileIcon | undefined {
  return typeof raw === 'string' && SCENE_PROFILE_ICON_SET.has(raw)
    ? (raw as SceneProfileIcon)
    : undefined;
}

function cleanName(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().slice(0, 80) : '';
}

function cleanDescription(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().slice(0, 240);
  return trimmed || undefined;
}

function cleanChannel(raw: unknown): BackendChannelBinding | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.mode === 'provider') {
    const providerId = typeof obj.providerId === 'string' ? obj.providerId.trim().slice(0, 100) : '';
    if (!providerId) return undefined;
    return { mode: 'provider', providerId };
  }
  if (obj.mode === 'official') {
    const accountId =
      typeof obj.accountId === 'string' && obj.accountId.trim()
        ? obj.accountId.trim().slice(0, 120)
        : undefined;
    return accountId ? { mode: 'official', accountId } : { mode: 'official' };
  }
  return undefined;
}

function cleanEntries(raw: unknown): SceneProfileBackendEntry[] {
  if (!Array.isArray(raw)) return [];
  const seenBackends = new Set<string>();
  const out: SceneProfileBackendEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const backendId = typeof obj.backendId === 'string' ? obj.backendId.trim().slice(0, 100) : '';
    if (!backendId || seenBackends.has(backendId)) continue;
    const channel = cleanChannel(obj.channel);
    if (!channel) continue;
    seenBackends.add(backendId);
    const model =
      typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim().slice(0, 200) : undefined;
    const reasoningEffort =
      typeof obj.reasoningEffort === 'string' && obj.reasoningEffort.trim()
        ? obj.reasoningEffort.trim().slice(0, 60)
        : undefined;
    out.push({
      backendId,
      channel,
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    });
    if (out.length >= MAX_SCENE_PROFILE_ENTRIES) break;
  }
  return out;
}

function cleanTimestamp(raw: unknown, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.round(raw) : fallback;
}

/** 校验并归一化持久化的场景方案状态，自动清理悬空的 `activeProfileId` / `previousProfileId`。 */
export function parseSceneProfilesState(raw: unknown): SceneProfilesState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { items: [] };
  }
  const obj = raw as Record<string, unknown>;
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const seenIds = new Set<string>();
  const items: SceneProfile[] = [];
  const now = Date.now();

  for (const rawItem of rawItems) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
    const item = rawItem as Record<string, unknown>;
    const rawId = typeof item.id === 'string' ? item.id.trim() : '';
    const id = rawId ? normalizeSceneProfileId(rawId) : '';
    const name = cleanName(item.name);
    if (!id || !name || seenIds.has(id)) continue;
    seenIds.add(id);

    const description = cleanDescription(item.description);
    const icon = cleanIcon(item.icon);
    const entries = cleanEntries(item.entries);
    const privacyMaskingEnabled =
      typeof item.privacyMaskingEnabled === 'boolean' ? item.privacyMaskingEnabled : undefined;
    const createdAt = cleanTimestamp(item.createdAt, now);
    const updatedAt = cleanTimestamp(item.updatedAt, createdAt);

    items.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(icon ? { icon } : {}),
      entries,
      ...(privacyMaskingEnabled !== undefined ? { privacyMaskingEnabled } : {}),
      createdAt,
      updatedAt,
    });
    if (items.length >= MAX_SCENE_PROFILES) break;
  }

  const rawActive = typeof obj.activeProfileId === 'string' ? obj.activeProfileId.trim() : '';
  const activeProfileId = rawActive && seenIds.has(rawActive) ? rawActive : undefined;

  const rawPrev = typeof obj.previousProfileId === 'string' ? obj.previousProfileId.trim() : '';
  const previousProfileId =
    rawPrev && seenIds.has(rawPrev) && rawPrev !== activeProfileId ? rawPrev : undefined;

  return {
    items,
    ...(activeProfileId ? { activeProfileId } : {}),
    ...(previousProfileId ? { previousProfileId } : {}),
  };
}

/** 新增或更新一条场景方案（未提供 `id` 时生成唯一 slug；更新时保留 `createdAt`）。 */
export function upsertSceneProfile(
  state: SceneProfilesState,
  input: UpsertSceneProfileInput,
  nowMs = Date.now(),
): { readonly state: SceneProfilesState; readonly profile: SceneProfile } {
  const name = cleanName(input.name);
  if (!name) {
    throw new Error('Scene profile name is required.');
  }

  const rawRequestedId = input.id?.trim() ?? '';
  const normalizedRequestedId = rawRequestedId ? normalizeSceneProfileId(rawRequestedId) : '';
  const prev = rawRequestedId
    ? state.items.find((p) => p.id === rawRequestedId || (normalizedRequestedId && p.id === normalizedRequestedId))
    : undefined;

  if (!prev && state.items.length >= MAX_SCENE_PROFILES) {
    throw new Error(`Maximum number of scene profiles (${MAX_SCENE_PROFILES}) reached.`);
  }

  const existingIds = new Set(state.items.map((p) => p.id));
  let id = prev?.id ?? (normalizedRequestedId || normalizeSceneProfileId(name) || `profile-${randomUUID().slice(0, 8)}`);
  if (!prev && existingIds.has(id)) {
    let suffix = 2;
    while (existingIds.has(`${id}-${suffix}`)) {
      suffix += 1;
    }
    id = `${id}-${suffix}`;
  }

  const timestamp = cleanTimestamp(nowMs, Date.now());
  const description =
    input.description !== undefined ? cleanDescription(input.description) : prev?.description;
  const icon = input.icon !== undefined ? cleanIcon(input.icon) : prev?.icon;
  const entries = cleanEntries(input.entries);

  let privacyMaskingEnabled: boolean | undefined;
  if (input.privacyMaskingEnabled === null) {
    privacyMaskingEnabled = undefined;
  } else if (typeof input.privacyMaskingEnabled === 'boolean') {
    privacyMaskingEnabled = input.privacyMaskingEnabled;
  } else {
    privacyMaskingEnabled = prev?.privacyMaskingEnabled;
  }

  const profile: SceneProfile = {
    id,
    name,
    ...(description ? { description } : {}),
    ...(icon ? { icon } : {}),
    entries,
    ...(privacyMaskingEnabled !== undefined ? { privacyMaskingEnabled } : {}),
    createdAt: prev?.createdAt ?? timestamp,
    updatedAt: timestamp,
  };

  const items = prev
    ? state.items.map((p) => (p.id === id ? profile : p))
    : [...state.items, profile];

  return {
    state: {
      items,
      ...(state.activeProfileId ? { activeProfileId: state.activeProfileId } : {}),
      ...(state.previousProfileId ? { previousProfileId: state.previousProfileId } : {}),
    },
    profile,
  };
}

/** 删除指定场景方案，并同步清理失效的 `activeProfileId` / `previousProfileId`。 */
export function deleteSceneProfile(state: SceneProfilesState, id: string): SceneProfilesState {
  const targetId = id.trim();
  if (!targetId || !state.items.some((p) => p.id === targetId)) {
    return state;
  }
  const items = state.items.filter((p) => p.id !== targetId);
  const activeProfileId = state.activeProfileId === targetId ? undefined : state.activeProfileId;
  const previousProfileId =
    state.previousProfileId === targetId || state.previousProfileId === activeProfileId
      ? undefined
      : state.previousProfileId;

  return {
    items,
    ...(activeProfileId ? { activeProfileId } : {}),
    ...(previousProfileId ? { previousProfileId } : {}),
  };
}

/** 标记指定场景方案为当前激活态，并将先前激活的方案移入 `previousProfileId` 以支持一键回退。 */
export function markActiveSceneProfile(state: SceneProfilesState, id: string): SceneProfilesState {
  const targetId = id.trim();
  if (!targetId || !state.items.some((p) => p.id === targetId)) {
    return state;
  }
  if (state.activeProfileId === targetId) {
    return state;
  }
  const currentActiveValid =
    state.activeProfileId && state.items.some((p) => p.id === state.activeProfileId)
      ? state.activeProfileId
      : undefined;
  const existingPreviousValid =
    state.previousProfileId &&
    state.previousProfileId !== targetId &&
    state.items.some((p) => p.id === state.previousProfileId)
      ? state.previousProfileId
      : undefined;
  const previousProfileId = currentActiveValid ?? existingPreviousValid;

  return {
    items: [...state.items],
    activeProfileId: targetId,
    ...(previousProfileId ? { previousProfileId } : {}),
  };
}

/**
 * 当第三方服务商或官方账号被删除时，清理所有场景方案中指向该引用的条目，
 * 将其安全回退为 `{ mode: 'official' }`，避免场景方案残留悬空引用。
 */
export function pruneDeletedReferencesFromProfiles(
  state: SceneProfilesState,
  opts: PruneSceneProfileReferencesOptions,
): SceneProfilesState {
  const deletedProviderId = opts.deletedProviderId?.trim() || undefined;
  const deletedAccountId = opts.deletedAccountId?.trim() || undefined;
  if (!deletedProviderId && !deletedAccountId) {
    return state;
  }
  const deletedSystemBackend =
    deletedAccountId && deletedAccountId.startsWith('system:')
      ? deletedAccountId.slice('system:'.length)
      : undefined;

  let anyChanged = false;
  const nextItems = state.items.map((profile) => {
    let profileChanged = false;
    const nextEntries: SceneProfileBackendEntry[] = [];
    for (const entry of profile.entries) {
      if (
        deletedProviderId &&
        entry.channel.mode === 'provider' &&
        entry.channel.providerId === deletedProviderId
      ) {
        profileChanged = true;
        nextEntries.push({
          ...entry,
          channel: { mode: 'official' } as const,
        });
        continue;
      }
      if (
        deletedSystemBackend &&
        entry.backendId === deletedSystemBackend &&
        entry.channel.mode === 'official' &&
        (!entry.channel.accountId || entry.channel.accountId === deletedAccountId)
      ) {
        profileChanged = true;
        continue;
      }
      if (
        deletedAccountId &&
        entry.channel.mode === 'official' &&
        entry.channel.accountId === deletedAccountId
      ) {
        profileChanged = true;
        nextEntries.push({
          ...entry,
          channel: { mode: 'official' } as const,
        });
        continue;
      }
      nextEntries.push(entry);
    }

    if (!profileChanged) return profile;
    anyChanged = true;
    return {
      ...profile,
      entries: nextEntries,
    };
  });

  if (!anyChanged) {
    return state;
  }
  return {
    items: nextItems,
    ...(state.activeProfileId ? { activeProfileId: state.activeProfileId } : {}),
    ...(state.previousProfileId ? { previousProfileId: state.previousProfileId } : {}),
  };
}
