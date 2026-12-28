/**
 * 移动端多路由竞速探测与智能选路（HedgedDial / LanProbeRace）：
 * - 优先起跑局域网直连（`lan`）与低延迟直连（`tailscale`）；
 * - 若当前层级在 `staggerDelayMs`（默认 250ms）内未连上（或提前全部失败），立即并行起跑下一优先级候选（`quick-tunnel` / `relay`）；
 * - 最先完成握手者胜出，立即 `AbortController.abort()` 取消所有落败探测并清理所有定时器，同时回收迟到成功的连接；
 * - 内置有界环形断链日志 `LinkDropJournal`（默认上限 50 条）供诊断面板序列化展示。
 */

export type DialRouteKind = 'lan' | 'tailscale' | 'quick-tunnel' | 'relay';

export interface DialCandidate {
  readonly id: string;
  readonly kind: DialRouteKind;
  readonly url: string;
  /** 可选自定义优先级层级（数字越小越先起跑）；省略时按默认策略分配。 */
  readonly priority?: number;
}

export type DialAttemptStatus = 'won' | 'failed' | 'aborted' | 'skipped';

export interface DialAttemptTelemetry {
  readonly id: string;
  readonly kind: DialRouteKind;
  readonly url: string;
  readonly status: DialAttemptStatus;
  readonly durationMs?: number;
  readonly error?: string;
}

export interface HedgedDialResult<T> {
  readonly handle: T;
  readonly winner: DialCandidate;
  readonly route: DialRouteKind;
  readonly rttMs: number;
  readonly totalElapsedMs: number;
  readonly attempts: readonly DialAttemptTelemetry[];
}

export interface HedgedDialOptions<T> {
  /** 执行单条候选路由探测与握手；必须响应 `signal` 以支持即时取消。 */
  readonly dial: (candidate: DialCandidate, signal: AbortSignal) => Promise<T>;
  /** 若某候选在胜出者确定后迟到完成，调用此函数释放资源防止泄漏。 */
  readonly dispose?: (handle: T, candidate: DialCandidate) => void;
  /** 优先级层级之间的错峰起跑延迟（毫秒，默认 `250`）。 */
  readonly staggerDelayMs?: number;
  /** 整体超时上限（毫秒，可选）。 */
  readonly totalTimeoutMs?: number;
  /** 外部取消信号（可选）。 */
  readonly signal?: AbortSignal;
  /** 可选断链/失败日志记录器。 */
  readonly journal?: LinkDropJournal;
  /** 单调时钟（用于计算 RTT，默认优先使用 `performance.now()`）。 */
  readonly now?: () => number;
  /** 墙上时钟（用于写入日志时间戳，默认 `Date.now()`）。 */
  readonly wallNow?: () => number;
}

export interface LinkDropEntry {
  readonly timestamp: number;
  readonly route: DialRouteKind;
  readonly candidateId?: string;
  readonly url?: string;
  readonly reason: string;
  readonly code?: number;
  readonly rttMs?: number;
  readonly detail?: string;
}

export const DEFAULT_STAGGER_DELAY_MS = 250;
export const DEFAULT_LINK_DROP_JOURNAL_CAPACITY = 50;

const DEFAULT_ROUTE_PRIORITY: Readonly<Record<DialRouteKind, number>> = {
  lan: 0,
  tailscale: 0,
  'quick-tunnel': 1,
  relay: 2,
};

function defaultMonotonicNow(): number {
  if (typeof globalThis.performance?.now === 'function') {
    return globalThis.performance.now();
  }
  return Date.now();
}

function formatErrorReason(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

/** 汇总所有候选路由失败原因的错误对象。 */
export class HedgedDialError extends Error {
  readonly attempts: readonly DialAttemptTelemetry[];

  constructor(message: string, attempts: readonly DialAttemptTelemetry[]) {
    super(message);
    this.name = 'HedgedDialError';
    this.attempts = attempts;
  }
}

/**
 * 有界环形缓冲断链日志（默认最多保留 50 条，超出时淘汰最旧记录），可直接 JSON 序列化供诊断 UI 展示。
 */
export class LinkDropJournal {
  readonly maxEntries: number;
  private readonly buffer: LinkDropEntry[] = [];

  constructor(maxEntries: number = DEFAULT_LINK_DROP_JOURNAL_CAPACITY) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.buffer.length;
  }

  record(entry: LinkDropEntry): void {
    const normalized: LinkDropEntry = {
      timestamp: entry.timestamp,
      route: entry.route,
      ...(entry.candidateId !== undefined ? { candidateId: entry.candidateId } : {}),
      ...(entry.url !== undefined ? { url: entry.url } : {}),
      reason: entry.reason,
      ...(entry.code !== undefined ? { code: entry.code } : {}),
      ...(entry.rttMs !== undefined ? { rttMs: entry.rttMs } : {}),
      ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
    };
    if (this.buffer.length >= this.maxEntries) {
      this.buffer.shift();
    }
    this.buffer.push(normalized);
  }

  /** 返回从旧到新排列的浅拷贝日志数组。 */
  entries(): LinkDropEntry[] {
    return [...this.buffer];
  }

  latest(): LinkDropEntry | undefined {
    return this.buffer[this.buffer.length - 1];
  }

  clear(): void {
    this.buffer.length = 0;
  }

  toJSON(): LinkDropEntry[] {
    return this.entries();
  }

  static fromJSON(
    raw: unknown,
    maxEntries: number = DEFAULT_LINK_DROP_JOURNAL_CAPACITY,
  ): LinkDropJournal {
    const journal = new LinkDropJournal(maxEntries);
    if (!Array.isArray(raw)) return journal;
    for (const item of raw) {
      if (typeof item !== 'object' || item === null) continue;
      const obj = item as Record<string, unknown>;
      if (
        typeof obj.timestamp !== 'number' ||
        (obj.route !== 'lan' &&
          obj.route !== 'tailscale' &&
          obj.route !== 'quick-tunnel' &&
          obj.route !== 'relay') ||
        typeof obj.reason !== 'string'
      ) {
        continue;
      }
      journal.record({
        timestamp: obj.timestamp,
        route: obj.route,
        candidateId: typeof obj.candidateId === 'string' ? obj.candidateId : undefined,
        url: typeof obj.url === 'string' ? obj.url : undefined,
        reason: obj.reason,
        code: typeof obj.code === 'number' ? obj.code : undefined,
        rttMs: typeof obj.rttMs === 'number' ? obj.rttMs : undefined,
        detail: typeof obj.detail === 'string' ? obj.detail : undefined,
      });
    }
    return journal;
  }
}

function groupCandidatesByPriority(candidates: readonly DialCandidate[]): DialCandidate[][] {
  const tiers = new Map<number, DialCandidate[]>();
  for (const candidate of candidates) {
    const priority = candidate.priority ?? DEFAULT_ROUTE_PRIORITY[candidate.kind];
    const existing = tiers.get(priority);
    if (existing) {
      existing.push(candidate);
    } else {
      tiers.set(priority, [candidate]);
    }
  }
  return [...tiers.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, group]) => group);
}

/**
 * 并行竞速探测多条候选路由：
 * - 第一层（通常为 `lan` + `tailscale`）立即同时起跑；
 * - 若在 `staggerDelayMs` 内未决出胜者，或当前所有已起跑候选全部失败，则立即起跑下一层；
 * - 任一候选率先成功后，立即中止所有其他探测、清理全部定时器，并返回胜出结果与遥测数据。
 */
export async function hedgedDial<T>(
  candidates: readonly DialCandidate[],
  options: HedgedDialOptions<T>,
): Promise<HedgedDialResult<T>> {
  if (candidates.length === 0) {
    throw new HedgedDialError('No dial candidates provided', []);
  }

  const staggerDelayMs = Math.max(0, options.staggerDelayMs ?? DEFAULT_STAGGER_DELAY_MS);
  const now = options.now ?? defaultMonotonicNow;
  const wallNow = options.wallNow ?? (() => Date.now());
  const tiers = groupCandidatesByPriority(candidates);
  const startedAt = now();

  const attemptRecords = new Map<string, DialAttemptTelemetry>();
  const controllers = new Map<string, AbortController>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  for (const candidate of candidates) {
    attemptRecords.set(candidate.id, {
      id: candidate.id,
      kind: candidate.kind,
      url: candidate.url,
      status: 'skipped',
    });
  }

  const buildAttemptsList = (): DialAttemptTelemetry[] =>
    candidates.map((c) => attemptRecords.get(c.id)!);

  let settled = false;
  let nextTierIndex = 0;
  let inFlightCount = 0;
  let pendingStaggerTimer: ReturnType<typeof setTimeout> | undefined;
  let totalTimeoutTimer: ReturnType<typeof setTimeout> | undefined;

  const clearAllTimers = (): void => {
    if (pendingStaggerTimer !== undefined) {
      clearTimeout(pendingStaggerTimer);
      pendingStaggerTimer = undefined;
    }
    if (totalTimeoutTimer !== undefined) {
      clearTimeout(totalTimeoutTimer);
      totalTimeoutTimer = undefined;
    }
    for (const timer of timers) {
      clearTimeout(timer);
    }
    timers.clear();
  };

  const abortAllExcept = (winnerId?: string): void => {
    for (const [id, controller] of controllers.entries()) {
      if (id === winnerId) continue;
      if (!controller.signal.aborted) {
        controller.abort(winnerId ? new Error(`Canceled: ${winnerId} won race`) : new Error('Dial canceled'));
      }
      const prev = attemptRecords.get(id);
      if (prev && prev.status === 'skipped') {
        attemptRecords.set(id, { ...prev, status: 'aborted' });
      }
    }
  };

  return await new Promise<HedgedDialResult<T>>((resolve, reject) => {
    const onExternalAbort = (): void => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      abortAllExcept();
      const reason = options.signal?.reason
        ? formatErrorReason(options.signal.reason)
        : 'Dial aborted by caller';
      const attempts = buildAttemptsList();
      reject(new HedgedDialError(reason, attempts));
    };

    const cleanupExternalAbort = (): void => {
      if (options.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    };

    if (options.signal?.aborted) {
      onExternalAbort();
      return;
    }

    if (options.signal) {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const failIfExhausted = (): void => {
      if (settled) return;
      if (inFlightCount === 0 && nextTierIndex >= tiers.length) {
        settled = true;
        clearAllTimers();
        cleanupExternalAbort();
        const attempts = buildAttemptsList();
        const summary = attempts
          .map((a) => `${a.kind}(${a.id}): ${a.error ?? a.status}`)
          .join('; ');
        reject(new HedgedDialError(`All dial candidates failed: ${summary}`, attempts));
      }
    };

    const scheduleNextTier = (): void => {
      if (settled || nextTierIndex >= tiers.length) return;
      if (pendingStaggerTimer !== undefined) {
        clearTimeout(pendingStaggerTimer);
        timers.delete(pendingStaggerTimer);
        pendingStaggerTimer = undefined;
      }
      const timer = setTimeout(() => {
        timers.delete(timer);
        pendingStaggerTimer = undefined;
        launchNextTier();
      }, staggerDelayMs);
      pendingStaggerTimer = timer;
      timers.add(timer);
    };

    const launchCandidate = (candidate: DialCandidate): void => {
      if (settled) return;
      const controller = new AbortController();
      controllers.set(candidate.id, controller);
      const attemptStart = now();
      inFlightCount += 1;

      void (async () => {
        try {
          const handle = await options.dial(candidate, controller.signal);
          const durationMs = Math.max(0, now() - attemptStart);
          inFlightCount -= 1;

          if (settled || controller.signal.aborted) {
            options.dispose?.(handle, candidate);
            if (!settled) {
              attemptRecords.set(candidate.id, {
                id: candidate.id,
                kind: candidate.kind,
                url: candidate.url,
                status: 'aborted',
                durationMs,
              });
              failIfExhausted();
            }
            return;
          }

          settled = true;
          clearAllTimers();
          cleanupExternalAbort();

          attemptRecords.set(candidate.id, {
            id: candidate.id,
            kind: candidate.kind,
            url: candidate.url,
            status: 'won',
            durationMs,
          });
          abortAllExcept(candidate.id);

          resolve({
            handle,
            winner: candidate,
            route: candidate.kind,
            rttMs: durationMs,
            totalElapsedMs: Math.max(0, now() - startedAt),
            attempts: buildAttemptsList(),
          });
        } catch (error) {
          const durationMs = Math.max(0, now() - attemptStart);
          inFlightCount -= 1;
          const wasAborted = settled || controller.signal.aborted;
          const reason = formatErrorReason(error);

          attemptRecords.set(candidate.id, {
            id: candidate.id,
            kind: candidate.kind,
            url: candidate.url,
            status: wasAborted ? 'aborted' : 'failed',
            durationMs,
            error: reason,
          });

          if (!wasAborted) {
            options.journal?.record({
              timestamp: wallNow(),
              route: candidate.kind,
              candidateId: candidate.id,
              url: candidate.url,
              reason,
              rttMs: durationMs,
            });
          }

          if (settled) return;

          // 当前已起跑探测全部提前失败时，不等 staggerDelayMs 立即起跑下一层。
          if (inFlightCount === 0 && nextTierIndex < tiers.length) {
            if (pendingStaggerTimer !== undefined) {
              clearTimeout(pendingStaggerTimer);
              timers.delete(pendingStaggerTimer);
              pendingStaggerTimer = undefined;
            }
            launchNextTier();
          } else {
            failIfExhausted();
          }
        }
      })();
    };

    const launchNextTier = (): void => {
      if (settled || nextTierIndex >= tiers.length) return;
      const tier = tiers[nextTierIndex]!;
      nextTierIndex += 1;

      for (const candidate of tier) {
        launchCandidate(candidate);
      }

      if (!settled && nextTierIndex < tiers.length) {
        scheduleNextTier();
      }
    };

    if (options.totalTimeoutMs !== undefined && options.totalTimeoutMs >= 0) {
      totalTimeoutTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        clearAllTimers();
        cleanupExternalAbort();
        abortAllExcept();
        const attempts = buildAttemptsList();
        const summary = attempts
          .map((a) => `${a.kind}(${a.id}): ${a.error ?? a.status}`)
          .join('; ');
        options.journal?.record({
          timestamp: wallNow(),
          route: candidates[0]!.kind,
          reason: `Hedged dial timed out after ${options.totalTimeoutMs}ms`,
          detail: summary,
        });
        reject(new HedgedDialError(`Hedged dial timed out after ${options.totalTimeoutMs}ms: ${summary}`, attempts));
      }, options.totalTimeoutMs);
      timers.add(totalTimeoutTimer);
    }

    launchNextTier();
  });
}
