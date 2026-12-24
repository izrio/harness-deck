/**
 * 单服务商多 API Key 槽位池调度与独立 429/5xx 冷却退避（纯逻辑，时钟可注入）。
 */
import type {
  ProviderApiKeySlotConfig,
  ProviderApiKeySlotView,
  ProviderConfig,
} from '@harness-deck/shared';
import {
  DEFAULT_COOLDOWN_SECONDS,
  MAX_COOLDOWN_SECONDS,
  parseRetryAfterMs,
  type RecordFailureOptions,
} from './ProviderFailoverPool.ts';

const MAX_BACKOFF_EXPONENT = 4;

export interface ProviderKeyPoolOptions {
  readonly now?: () => number;
  readonly defaultCooldownSeconds?: number;
  readonly onChange?: () => void;
}

export interface KeyCooldownStatus {
  readonly providerId: string;
  readonly keyId: string;
  readonly until: number;
  readonly reason: string;
  readonly consecutiveFailures: number;
}

export interface ResolvedApiKeySlot {
  readonly id: string;
  readonly apiKey: string;
  readonly disabled?: boolean;
}

function poolKey(providerId: string, keyId: string): string {
  return `${providerId}::${keyId}`;
}

export class ProviderKeyPool {
  private readonly now: () => number;
  private readonly defaultCooldownSeconds: number;
  private readonly onChange?: () => void;
  private readonly cooldowns = new Map<string, KeyCooldownStatus>();
  private readonly failureCounts = new Map<string, number>();
  private readonly cursors = new Map<string, number>();

  constructor(options?: ProviderKeyPoolOptions) {
    this.now = options?.now ?? (() => Date.now());
    const configuredDefault = options?.defaultCooldownSeconds;
    this.defaultCooldownSeconds =
      typeof configuredDefault === 'number' && Number.isFinite(configuredDefault) && configuredDefault > 0
        ? Math.min(MAX_COOLDOWN_SECONDS, configuredDefault)
        : DEFAULT_COOLDOWN_SECONDS;
    this.onChange = options?.onChange;
  }

  /**
   * 按服务商的 `keyRotation` 策略（`rotate` 轮询或 `order` 顺序）返回有序待尝试的 API Key 槽位：
   * - 自动过滤禁用或空密钥槽位；
   * - 优先返回未冷却槽位；
   * - 若所有槽位均在冷却期内，返回最早解除冷却的一项作为兜底。
   */
  selectOrderedKeys(
    provider: Pick<ProviderConfig, 'id' | 'keyRotation'>,
    resolvedSlots: readonly ResolvedApiKeySlot[],
  ): ResolvedApiKeySlot[] {
    const enabled = resolvedSlots.filter((slot) => !slot.disabled && slot.apiKey.trim().length > 0);
    if (enabled.length === 0) return [];

    const ready: ResolvedApiKeySlot[] = [];
    const cooled: { readonly slot: ResolvedApiKeySlot; readonly cooldown: KeyCooldownStatus }[] = [];

    for (const slot of enabled) {
      const cd = this.getCooldown(provider.id, slot.id);
      if (cd) {
        cooled.push({ slot, cooldown: cd });
      } else {
        ready.push(slot);
      }
    }

    if (ready.length > 0) {
      if (provider.keyRotation === 'order') {
        return ready;
      }
      const cursor = this.cursors.get(provider.id) ?? 0;
      const start = cursor % ready.length;
      this.cursors.set(provider.id, (start + 1) % ready.length);
      return [...ready.slice(start), ...ready.slice(0, start)];
    }

    // 全部槽位处于冷却期：选择最早解冻的一个作为最后兜底
    let earliest = cooled[0]!;
    for (let i = 1; i < cooled.length; i++) {
      if (cooled[i]!.cooldown.until < earliest.cooldown.until) {
        earliest = cooled[i]!;
      }
    }
    return [earliest.slot];
  }

  /** 记录单个 Key 的 429/5xx 失败并按指数退避（及 Retry-After）写入独立冷却。 */
  recordKeyFailure(
    providerId: string,
    keyId: string,
    reason: string,
    opts?: RecordFailureOptions,
  ): KeyCooldownStatus {
    const nowMs = this.now();
    const k = poolKey(providerId, keyId);
    const consecutiveFailures = (this.failureCounts.get(k) ?? 0) + 1;
    this.failureCounts.set(k, consecutiveFailures);

    const rawBase = opts?.baseCooldownSeconds;
    const baseSec =
      typeof rawBase === 'number' && Number.isFinite(rawBase) && rawBase > 0
        ? Math.min(MAX_COOLDOWN_SECONDS, rawBase)
        : this.defaultCooldownSeconds;
    const exponent = Math.min(consecutiveFailures - 1, MAX_BACKOFF_EXPONENT);
    const computedMs = Math.min(MAX_COOLDOWN_SECONDS, baseSec * 2 ** exponent) * 1_000;
    const retryAfterMs = parseRetryAfterMs(opts?.retryAfterHeader, nowMs);
    const effectiveMs = Math.min(
      MAX_COOLDOWN_SECONDS * 1_000,
      Math.max(computedMs, retryAfterMs ?? 0),
    );

    const status: KeyCooldownStatus = {
      providerId,
      keyId,
      until: nowMs + effectiveMs,
      reason: reason.trim() || 'Transient upstream error',
      consecutiveFailures,
    };
    this.cooldowns.set(k, status);
    this.onChange?.();
    return status;
  }

  /** Key 调用成功后立即清零其连续失败计数并解除冷却。 */
  recordKeySuccess(providerId: string, keyId: string): void {
    const k = poolKey(providerId, keyId);
    const hadCooldown = this.cooldowns.delete(k);
    this.failureCounts.delete(k);
    if (hadCooldown) {
      this.onChange?.();
    }
  }

  /** 手动清除单个 Key、某个服务商全部 Key 或全局全部 Key 的冷却与失败记录。 */
  clearCooldown(providerId?: string, keyId?: string): boolean {
    if (providerId !== undefined && keyId !== undefined) {
      const k = poolKey(providerId, keyId);
      const removedCd = this.cooldowns.delete(k);
      const removedCount = this.failureCounts.delete(k);
      if (removedCd) this.onChange?.();
      return removedCd || removedCount;
    }
    if (providerId !== undefined) {
      const prefix = `${providerId}::`;
      let removedCd = false;
      let removedAny = false;
      for (const k of [...this.cooldowns.keys()]) {
        if (k.startsWith(prefix)) {
          this.cooldowns.delete(k);
          removedCd = true;
          removedAny = true;
        }
      }
      for (const k of [...this.failureCounts.keys()]) {
        if (k.startsWith(prefix)) {
          this.failureCounts.delete(k);
          removedAny = true;
        }
      }
      if (removedCd) this.onChange?.();
      return removedAny;
    }
    const hadCd = this.cooldowns.size > 0;
    const hadAny = hadCd || this.failureCounts.size > 0;
    this.cooldowns.clear();
    this.failureCounts.clear();
    if (hadCd) this.onChange?.();
    return hadAny;
  }

  /** 查询单个 Key 当前是否仍处于冷却期；已过期则自动清理并返回 undefined。 */
  getCooldown(providerId: string, keyId: string): KeyCooldownStatus | undefined {
    const k = poolKey(providerId, keyId);
    const status = this.cooldowns.get(k);
    if (!status) return undefined;
    if (status.until <= this.now()) {
      this.cooldowns.delete(k);
      return undefined;
    }
    return status;
  }

  /** 构造服务商多 Key 槽位的运行时状态视图（供 Webview 展示冷却倒计时与密钥状态）。 */
  buildSlotViews(
    providerId: string,
    slots: readonly ProviderApiKeySlotConfig[] | undefined,
    secretPresentIds: ReadonlySet<string>,
  ): ProviderApiKeySlotView[] {
    if (!slots?.length) return [];
    return slots.map((slot) => {
      const cd = this.getCooldown(providerId, slot.id);
      return {
        ...slot,
        hasSecret: secretPresentIds.has(slot.id),
        ...(cd ? { cooldownUntil: cd.until, cooldownReason: cd.reason } : {}),
      };
    });
  }
}
