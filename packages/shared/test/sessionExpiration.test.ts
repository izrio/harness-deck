import { describe, expect, it } from 'vitest';
import { parseWebviewMessage } from '../src/bridge.ts';
import {
  DEFAULT_SESSION_EXPIRATION_DAYS,
  MAX_SESSION_EXPIRATION_DAYS,
  SESSION_EXPIRATION_DAY_MS,
  filterUnexpiredSessions,
  isSessionExpired,
  normalizeSessionExpirationDays,
} from '../src/index.ts';

describe('sessionExpiration', () => {
  const now = new Date('2026-12-03T12:00:00Z').getTime();

  it('归一化配置值：缺失或负数回落默认 7 天，0 表示永不过期，过大截断上限', () => {
    expect(DEFAULT_SESSION_EXPIRATION_DAYS).toBe(7);
    expect(normalizeSessionExpirationDays(undefined)).toBe(7);
    expect(normalizeSessionExpirationDays(null)).toBe(7);
    expect(normalizeSessionExpirationDays('7')).toBe(7);
    expect(normalizeSessionExpirationDays(Number.NaN)).toBe(7);
    expect(normalizeSessionExpirationDays(-3)).toBe(7);
    expect(normalizeSessionExpirationDays(0)).toBe(0);
    expect(normalizeSessionExpirationDays(14.4)).toBe(14);
    expect(normalizeSessionExpirationDays(99_999)).toBe(MAX_SESSION_EXPIRATION_DAYS);
  });

  it('按 updatedAt 判定是否过期，并豁免永不过期、运行中、等待确认、keep 与无时间戳会话', () => {
    const within7d = now - 7 * SESSION_EXPIRATION_DAY_MS;
    const over7d = now - 7 * SESSION_EXPIRATION_DAY_MS - 1;

    expect(isSessionExpired({ updatedAt: within7d }, 7, now)).toBe(false);
    expect(isSessionExpired({ updatedAt: over7d }, 7, now)).toBe(true);

    // 0 表示永不过期
    expect(isSessionExpired({ updatedAt: over7d }, 0, now)).toBe(false);

    // 运行中 / 等待确认 / keep 豁免
    expect(isSessionExpired({ updatedAt: over7d, running: true }, 7, now)).toBe(false);
    expect(isSessionExpired({ updatedAt: over7d, needsAttention: true }, 7, now)).toBe(false);
    expect(isSessionExpired({ updatedAt: over7d }, 7, now, { keep: true })).toBe(false);

    // 无效时间戳不误判隐藏
    expect(isSessionExpired({ updatedAt: 0 }, 7, now)).toBe(false);
    expect(isSessionExpired({ updatedAt: -1 }, 7, now)).toBe(false);
  });

  it('filterUnexpiredSessions 过滤过期项且支持 keepIds 豁免', () => {
    const list = [
      { id: 'fresh', updatedAt: now - 2 * SESSION_EXPIRATION_DAY_MS, running: false },
      { id: 'stale-idle', updatedAt: now - 10 * SESSION_EXPIRATION_DAY_MS, running: false },
      { id: 'stale-running', updatedAt: now - 10 * SESSION_EXPIRATION_DAY_MS, running: true },
      { id: 'stale-open', updatedAt: now - 10 * SESSION_EXPIRATION_DAY_MS, running: false },
    ];

    expect(
      filterUnexpiredSessions(list, 7, now, new Set(['stale-open'])).map((s) => s.id),
    ).toEqual(['fresh', 'stale-running', 'stale-open']);

    expect(filterUnexpiredSessions(list, 30, now).map((s) => s.id)).toEqual([
      'fresh',
      'stale-idle',
      'stale-running',
      'stale-open',
    ]);

    expect(filterUnexpiredSessions(list, 0, now).map((s) => s.id)).toEqual([
      'fresh',
      'stale-idle',
      'stale-running',
      'stale-open',
    ]);
  });

  it('bridge setPreferences schema 接受合法的 sessionExpirationDays 并拒绝非法值', () => {
    expect(
      parseWebviewMessage({ type: 'setPreferences', payload: { sessionExpirationDays: 0 } }),
    ).toEqual({ type: 'setPreferences', payload: { sessionExpirationDays: 0 } });
    expect(
      parseWebviewMessage({ type: 'setPreferences', payload: { sessionExpirationDays: 30 } }),
    ).toEqual({ type: 'setPreferences', payload: { sessionExpirationDays: 30 } });
    expect(
      parseWebviewMessage({ type: 'setPreferences', payload: { sessionExpirationDays: -1 } }),
    ).toBeUndefined();
    expect(
      parseWebviewMessage({ type: 'setPreferences', payload: { sessionExpirationDays: 3.5 } }),
    ).toBeUndefined();
  });
});
