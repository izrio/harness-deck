/**
 * 服务商故障转移候选池、429/5xx 指数退避冷却表与首包超时控制（纯逻辑，时钟可注入）。
 */
import type {
  ProviderConfig,
  ProviderCooldownStatus,
  ProviderFailoverAttempt,
} from '@harness-deck/shared';

export const DEFAULT_COOLDOWN_SECONDS = 60;
export const MAX_COOLDOWN_SECONDS = 3_600;
const MAX_BACKOFF_EXPONENT = 4;

const RETRYABLE_HTTP_STATUSES = new Set<number>([408, 429, 500, 502, 503, 504, 529]);

/** 判断 HTTP 状态码是否属于可重试 / 应触发故障转移与冷却的临时故障。 */
export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_HTTP_STATUSES.has(status);
}

/**
 * 解析 HTTP `Retry-After` 响应头，支持非负秒数（delta-seconds）与 HTTP-date 两种格式。
 * - 解析成功时返回距离 `nowMs` 的毫秒数（已过期日期返回 0）；
 * - 缺失或格式无效时返回 `undefined`。
 */
export function parseRetryAfterMs(header: string | null | undefined, nowMs: number = Date.now()): number | undefined {
  if (typeof header !== 'string') return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;

  if (/^[+-]?\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.round(seconds * 1_000);
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return undefined;
  return Math.max(0, Math.round(parsedMs - nowMs));
}

export interface ProviderFailoverPoolOptions {
  readonly now?: () => number;
  readonly defaultCooldownSeconds?: number;
  readonly onChange?: () => void;
}

export interface RecordFailureOptions {
  readonly baseCooldownSeconds?: number;
  readonly retryAfterHeader?: string | null;
}

export interface CandidateResolution {
  /** 待依次尝试的服务商列表（优先未冷却项；若全部处于冷却期，则返回最早解除冷却的一项作为兜底）。 */
  readonly candidates: readonly ProviderConfig[];
  /** 因处于冷却期而被跳过的候选记录。 */
  readonly skippedAttempts: readonly ProviderFailoverAttempt[];
  /** 是否所有候选服务商均处于冷却期（此时 `candidates` 仅包含最早解冻的兜底项）。 */
  readonly allCoolingDown: boolean;
}

export class ProviderFailoverPool {
  private readonly now: () => number;
  private readonly defaultCooldownSeconds: number;
  private readonly onChange?: () => void;
  private readonly cooldowns = new Map<string, ProviderCooldownStatus>();
  private readonly failureCounts = new Map<string, number>();

  constructor(options?: ProviderFailoverPoolOptions) {
    this.now = options?.now ?? (() => Date.now());
    const configuredDefault = options?.defaultCooldownSeconds;
    this.defaultCooldownSeconds =
      typeof configuredDefault === 'number' && Number.isFinite(configuredDefault) && configuredDefault > 0
        ? Math.min(MAX_COOLDOWN_SECONDS, configuredDefault)
        : DEFAULT_COOLDOWN_SECONDS;
    this.onChange = options?.onChange;
  }

  /**
   * 从主服务商出发按广度优先遍历 `[primaryId, ...fallbackProviderIds]`（去重并防环），
   * 分离就绪候选与冷却中候选。若所有候选均在冷却期内，选择最早解除冷却的候选作为兜底。
   */
  resolveCandidateOrder(
    primaryId: string,
    getProvider: (id: string) => ProviderConfig | undefined,
  ): CandidateResolution {
    const chain: ProviderConfig[] = [];
    const seen = new Set<string>();
    const queue: string[] = [primaryId];
    seen.add(primaryId);

    while (queue.length > 0) {
      const id = queue.shift()!;
      const provider = getProvider(id);
      if (!provider) continue;
      chain.push(provider);
      for (const fallbackId of provider.fallbackProviderIds ?? []) {
        const clean = fallbackId.trim();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        queue.push(clean);
      }
    }

    if (chain.length === 0) {
      return { candidates: [], skippedAttempts: [], allCoolingDown: false };
    }

    const ready: ProviderConfig[] = [];
    const cooled: { readonly provider: ProviderConfig; readonly status: ProviderCooldownStatus }[] = [];

    for (const provider of chain) {
      const status = this.isCoolingDown(provider.id);
      if (status) {
        cooled.push({ provider, status });
      } else {
        ready.push(provider);
      }
    }

    const toSkippedAttempt = (
      provider: ProviderConfig,
      status: ProviderCooldownStatus,
    ): ProviderFailoverAttempt => ({
      providerId: provider.id,
      providerName: provider.name,
      error: `Cooling down (${status.reason})`,
      skippedCooldown: true,
    });

    if (ready.length > 0) {
      return {
        candidates: ready,
        skippedAttempts: cooled.map(({ provider, status }) => toSkippedAttempt(provider, status)),
        allCoolingDown: false,
      };
    }

    // 所有候选都在冷却期：选择最早解除冷却的一项兜底尝试，其余标记为跳过
    let earliestIdx = 0;
    for (let i = 1; i < cooled.length; i++) {
      if (cooled[i]!.status.until < cooled[earliestIdx]!.status.until) {
        earliestIdx = i;
      }
    }
    const lastResort = cooled[earliestIdx]!;
    const skippedAttempts: ProviderFailoverAttempt[] = [];
    for (let i = 0; i < cooled.length; i++) {
      if (i === earliestIdx) continue;
      skippedAttempts.push(toSkippedAttempt(cooled[i]!.provider, cooled[i]!.status));
    }

    return {
      candidates: [lastResort.provider],
      skippedAttempts,
      allCoolingDown: true,
    };
  }

  /** 记录一次可重试失败并按指数退避（及可选 Retry-After）写入服务商冷却状态。 */
  recordFailure(
    providerId: string,
    reason: string,
    opts?: RecordFailureOptions,
  ): ProviderCooldownStatus {
    const nowMs = this.now();
    const consecutiveFailures = (this.failureCounts.get(providerId) ?? 0) + 1;
    this.failureCounts.set(providerId, consecutiveFailures);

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

    const status: ProviderCooldownStatus = {
      providerId,
      until: nowMs + effectiveMs,
      reason: reason.trim() || 'Transient upstream error',
      consecutiveFailures,
    };
    this.cooldowns.set(providerId, status);
    this.onChange?.();
    return status;
  }

  /** 请求成功后清零连续失败计数并解除该服务商的冷却状态。 */
  recordSuccess(providerId: string): void {
    const hadCooldown = this.cooldowns.delete(providerId);
    this.failureCounts.delete(providerId);
    if (hadCooldown) {
      this.onChange?.();
    }
  }

  /** 手动清除单个或全部服务商的冷却状态与失败计数。 */
  clearCooldown(providerId?: string): boolean {
    if (providerId !== undefined) {
      const removedCooldown = this.cooldowns.delete(providerId);
      const removedCount = this.failureCounts.delete(providerId);
      if (removedCooldown) {
        this.onChange?.();
      }
      return removedCooldown || removedCount;
    }
    const hadCooldowns = this.cooldowns.size > 0;
    const hadAny = hadCooldowns || this.failureCounts.size > 0;
    this.cooldowns.clear();
    this.failureCounts.clear();
    if (hadCooldowns) {
      this.onChange?.();
    }
    return hadAny;
  }

  /** 查询单个服务商当前是否仍处于冷却期；若已过期则自动清理过期冷却记录并返回 undefined。 */
  isCoolingDown(providerId: string): ProviderCooldownStatus | undefined {
    const status = this.cooldowns.get(providerId);
    if (!status) return undefined;
    if (status.until <= this.now()) {
      this.cooldowns.delete(providerId);
      return undefined;
    }
    return status;
  }

  /** 返回当前全部未过期的冷却记录，并顺带清理已过期条目。 */
  listCooldowns(): ProviderCooldownStatus[] {
    const nowMs = this.now();
    const active: ProviderCooldownStatus[] = [];
    for (const [id, status] of this.cooldowns) {
      if (status.until <= nowMs) {
        this.cooldowns.delete(id);
      } else {
        active.push(status);
      }
    }
    active.sort((a, b) => a.until - b.until || a.providerId.localeCompare(b.providerId));
    return active;
  }
}

export interface AnswerTimeoutController {
  readonly signal: AbortSignal;
  /** 收到首个响应字节 / token 时调用，立即取消首包超时计时器（仍保留父级取消信号的传递）。 */
  markFirstToken(): void;
  /** 释放计时器与父信号监听（幂等）。 */
  dispose(): void;
  /** 是否因首包超时触发了中止（父信号取消返回 false）。 */
  didTimeout(): boolean;
}

/**
 * 创建首包超时中止控制器：在未收到首字节前若超过 `timeoutMs` 自动中止请求，
 * 同时无泄漏地透传可选 `parentSignal` 的外部取消事件。
 */
export function createAnswerTimeoutController(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): AnswerTimeoutController {
  const controller = new AbortController();
  let timedOut = false;
  let firstTokenReceived = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const onParentAbort = (): void => {
    clearTimer();
    if (!controller.signal.aborted) {
      controller.abort(parentSignal?.reason);
    }
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  if (
    !controller.signal.aborted &&
    typeof timeoutMs === 'number' &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0
  ) {
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed || firstTokenReceived || controller.signal.aborted) return;
      timedOut = true;
      parentSignal?.removeEventListener('abort', onParentAbort);
      controller.abort(new Error(`Answer timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  }

  return {
    signal: controller.signal,
    markFirstToken(): void {
      firstTokenReceived = true;
      clearTimer();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearTimer();
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
    didTimeout(): boolean {
      return timedOut;
    },
  };
}
