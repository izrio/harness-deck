/**
 * 会话过期策略（默认 7 天）：
 * 超过设定天数未活跃的会话不展示在会话列表中，避免历史列表无限增长；
 * 设为 0 表示永不过期；底层历史文件永不删除，调大天数后可立即恢复展示。
 */

export const SESSION_EXPIRATION_DAY_MS = 86_400_000;

export const DEFAULT_SESSION_EXPIRATION_DAYS = 7;

export const MAX_SESSION_EXPIRATION_DAYS = 3650;

/** 设置页提供的过期天数预设（0 表示永不过期）。 */
export const SESSION_EXPIRATION_PRESETS = [1, 3, 7, 14, 30, 90, 0] as const;

/** 归一化会话过期天数配置：非法或缺失回落到默认 7 天，0 表示永不过期。 */
export function normalizeSessionExpirationDays(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_SESSION_EXPIRATION_DAYS;
  }
  const rounded = Math.round(raw);
  if (rounded < 0) return DEFAULT_SESSION_EXPIRATION_DAYS;
  if (rounded === 0) return 0;
  return Math.min(MAX_SESSION_EXPIRATION_DAYS, rounded);
}

export interface ExpirableSessionLike {
  readonly updatedAt: number;
  readonly running?: boolean;
  readonly needsAttention?: boolean;
}

/**
 * 判断单个会话是否已超过过期策略。
 * - `expirationDays === 0`（永不过期）：始终返回 false
 * - 正在运行、等待确认、或被显式标记 `keep`（如当前打开标签页）的会话：始终返回 false
 * - 缺少有效时间戳（`updatedAt <= 0`）的会话：不误判为过期
 */
export function isSessionExpired(
  session: ExpirableSessionLike,
  expirationDays: number,
  now: number = Date.now(),
  options?: { readonly keep?: boolean },
): boolean {
  if (options?.keep || session.running || session.needsAttention) return false;
  const days = normalizeSessionExpirationDays(expirationDays);
  if (days <= 0) return false;
  if (!Number.isFinite(session.updatedAt) || session.updatedAt <= 0) return false;
  return now - session.updatedAt > days * SESSION_EXPIRATION_DAY_MS;
}

/** 按会话过期策略过滤列表，保留未过期、运行中、等待确认或指定豁免的会话。 */
export function filterUnexpiredSessions<T extends ExpirableSessionLike & { readonly id: string }>(
  sessions: readonly T[],
  expirationDays: number,
  now: number = Date.now(),
  keepIds?: ReadonlySet<string>,
): T[] {
  const days = normalizeSessionExpirationDays(expirationDays);
  if (days <= 0) return [...sessions];
  return sessions.filter(
    (session) => !isSessionExpired(session, days, now, keepIds?.has(session.id) ? { keep: true } : undefined),
  );
}
