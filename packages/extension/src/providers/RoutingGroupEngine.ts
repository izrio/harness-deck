/**
 * 命名路由组引擎（Halo P0-1，参考 Magpie 路由策略）：
 * 支持 smart（EWMA 延迟+权重）/ order / rotate / usage / pace 五种策略、
 * 会话级 Prompt Cache 粘性保护、冷却期跳过与最早解冻兜底，以及决策轨迹记录（纯逻辑，时钟可注入）。
 */
import type {
  ProviderConfig,
  ProviderCooldownStatus,
  RoutingDecisionTrace,
  RoutingGroupConfig,
  RoutingGroupMember,
  RoutingGroupMemberRuntime,
  RoutingGroupView,
} from '@harness-deck/shared';
import { ROUTING_GROUP_MODEL_PREFIX } from './ProviderStore.ts';

export const DEFAULT_STICKY_TTL_MS = 300_000;
export const DEFAULT_MAX_TRACES = 30;
const EWMA_ALPHA = 0.3;
const DEFAULT_UNMEASURED_LATENCY_MS = 1_000;

export interface RoutingGroupEngineOptions {
  readonly now?: () => number;
  readonly stickyTtlMs?: number;
  readonly maxTraces?: number;
  readonly onChange?: () => void;
}

export interface RoutingResolutionContext {
  readonly getProvider: (providerId: string) => ProviderConfig | undefined;
  readonly isCoolingDown: (providerId: string) => ProviderCooldownStatus | undefined;
  readonly scope?: string;
}

export interface ResolvedRoutingCandidate {
  readonly member: RoutingGroupMember;
  readonly provider: ProviderConfig;
  readonly reason: string;
  readonly cacheStickyHit: boolean;
}

export interface SkippedRoutingMember {
  readonly member: RoutingGroupMember;
  readonly provider?: ProviderConfig;
  readonly reason: string;
  readonly cooldownUntil?: number;
}

export interface RoutingMemberResolution {
  readonly candidates: readonly ResolvedRoutingCandidate[];
  readonly skipped: readonly SkippedRoutingMember[];
  readonly allCoolingDown: boolean;
}

export interface RoutingOutcomeInput {
  readonly group: RoutingGroupConfig;
  readonly member: RoutingGroupMember;
  readonly provider: ProviderConfig;
  readonly reason: string;
  readonly cacheStickyHit?: boolean;
  readonly latencyMs?: number;
  readonly status?: number;
  readonly fallbackUsed?: boolean;
  readonly backendId?: string;
  readonly scope?: string;
  readonly ok: boolean;
}

export interface RoutingGroupTestResult {
  readonly ok: boolean;
  readonly decision?: RoutingDecisionTrace;
  readonly error?: string;
}

interface MemberStats {
  ewmaLatencyMs?: number;
  recentRequests: number;
  lastUsedAt?: number;
}

interface StickyEntry {
  readonly memberId: string;
  readonly usedAt: number;
}

function memberStatsKey(groupId: string, memberId: string): string {
  return `${groupId}::${memberId}`;
}

function stickyEntryKey(groupId: string, scope: string): string {
  return `${groupId}::${scope}`;
}

function memberWeight(member: RoutingGroupMember): number {
  return typeof member.weight === 'number' && Number.isFinite(member.weight) && member.weight > 0
    ? member.weight
    : 1;
}

/**
 * 计算 smart 策略得分（越小越优先）：
 * - 以 EWMA 延迟为主导（未采样成员采用中性基准值以便参与探索）；
 * - 对更高权重给予温和的偏好加成，不覆盖显著延迟差距。
 */
function smartScore(ewmaLatencyMs: number | undefined, weight: number): number {
  const baseLatency = ewmaLatencyMs ?? DEFAULT_UNMEASURED_LATENCY_MS;
  const weightFactor = Math.max(0.5, 1 + Math.log2(Math.max(0.1, weight)) * 0.08);
  return baseLatency / weightFactor;
}

export class RoutingGroupEngine {
  private readonly now: () => number;
  private readonly stickyTtlMs: number;
  private readonly maxTraces: number;
  private readonly onChange?: () => void;

  private readonly stats = new Map<string, MemberStats>();
  private readonly sticky = new Map<string, StickyEntry>();
  private readonly rotateCursors = new Map<string, number>();
  private readonly lastDecisionByGroup = new Map<string, RoutingDecisionTrace>();
  private readonly traces: RoutingDecisionTrace[] = [];
  private traceSeq = 0;

  constructor(options?: RoutingGroupEngineOptions) {
    this.now = options?.now ?? (() => Date.now());
    this.stickyTtlMs =
      typeof options?.stickyTtlMs === 'number' && Number.isFinite(options.stickyTtlMs) && options.stickyTtlMs > 0
        ? options.stickyTtlMs
        : DEFAULT_STICKY_TTL_MS;
    this.maxTraces =
      typeof options?.maxTraces === 'number' && Number.isFinite(options.maxTraces) && options.maxTraces > 0
        ? Math.round(options.maxTraces)
        : DEFAULT_MAX_TRACES;
    this.onChange = options?.onChange;
  }

  /**
   * 按路由组策略、健康状态与 Prompt Cache 粘性生成有序候选列表及跳过列表（供代理按序故障转移）。
   */
  resolveOrderedMembers(
    group: RoutingGroupConfig,
    context: RoutingResolutionContext,
  ): RoutingMemberResolution {
    return this.resolveInternal(group, context, false);
  }

  /**
   * 记录一次路由调用的结果：更新 EWMA 延迟、近期请求计数、粘性映射与决策轨迹。
   */
  recordOutcome(outcome: RoutingOutcomeInput): RoutingDecisionTrace {
    const nowMs = this.now();
    const key = memberStatsKey(outcome.group.id, outcome.member.id);
    const stat = this.stats.get(key) ?? { recentRequests: 0 };
    stat.recentRequests += 1;
    stat.lastUsedAt = nowMs;
    if (
      outcome.ok &&
      typeof outcome.latencyMs === 'number' &&
      Number.isFinite(outcome.latencyMs) &&
      outcome.latencyMs >= 0
    ) {
      stat.ewmaLatencyMs =
        stat.ewmaLatencyMs === undefined
          ? outcome.latencyMs
          : stat.ewmaLatencyMs * (1 - EWMA_ALPHA) + outcome.latencyMs * EWMA_ALPHA;
    }
    this.stats.set(key, stat);

    const trimmedScope = outcome.scope?.trim();
    if (trimmedScope) {
      const sKey = stickyEntryKey(outcome.group.id, trimmedScope);
      if (outcome.ok && outcome.group.cacheSticky !== false) {
        this.sticky.set(sKey, { memberId: outcome.member.id, usedAt: nowMs });
        if (this.sticky.size > 512) {
          for (const [k, v] of this.sticky) {
            if (nowMs - v.usedAt > this.stickyTtlMs) this.sticky.delete(k);
          }
          if (this.sticky.size > 512) {
            const oldestKey = this.sticky.keys().next().value;
            if (oldestKey) this.sticky.delete(oldestKey);
          }
        }
      } else if (!outcome.ok) {
        this.sticky.delete(sKey);
      }
    }

    const trace: RoutingDecisionTrace = {
      id: `route-${nowMs}-${++this.traceSeq}`,
      timestamp: nowMs,
      groupId: outcome.group.id,
      groupName: outcome.group.name,
      strategy: outcome.group.strategy,
      selectedProviderId: outcome.provider.id,
      selectedProviderName: outcome.provider.name,
      selectedModel: outcome.member.model,
      reason: outcome.reason,
      ...(outcome.cacheStickyHit ? { cacheStickyHit: true } : {}),
      ...(typeof outcome.latencyMs === 'number' && Number.isFinite(outcome.latencyMs)
        ? { latencyMs: Math.round(outcome.latencyMs) }
        : {}),
      ...(typeof outcome.status === 'number' ? { status: outcome.status } : {}),
      ...(outcome.fallbackUsed ? { fallbackUsed: true } : {}),
      ...(outcome.backendId ? { backendId: outcome.backendId } : {}),
    };

    this.traces.unshift(trace);
    if (this.traces.length > this.maxTraces) {
      this.traces.length = this.maxTraces;
    }
    this.lastDecisionByGroup.set(outcome.group.id, trace);
    this.onChange?.();
    return trace;
  }

  /** 构建下发给 Webview 的路由组运行态视图（含各成员健康态、延迟、冷却与当前活跃项）。 */
  buildGroupViews(
    groups: readonly RoutingGroupConfig[],
    getProvider: (providerId: string) => ProviderConfig | undefined,
    isCoolingDown: (providerId: string) => ProviderCooldownStatus | undefined,
  ): RoutingGroupView[] {
    const nowMs = this.now();
    return groups.map((group) => {
      const lastDecision = this.lastDecisionByGroup.get(group.id);
      const preview = this.resolveInternal(group, { getProvider, isCoolingDown }, true);
      const activeMemberId =
        (lastDecision
          ? group.members.find(
              (m) =>
                !m.disabled &&
                m.providerId === lastDecision.selectedProviderId &&
                m.model === lastDecision.selectedModel,
            )?.id
          : undefined) ?? preview.candidates[0]?.member.id;

      const memberStats: RoutingGroupMemberRuntime[] = group.members.map((member) => {
        const provider = getProvider(member.providerId);
        const cooldown = provider ? isCoolingDown(provider.id) : undefined;
        const activeCooldown = cooldown && cooldown.until > nowMs ? cooldown : undefined;
        const healthy = !member.disabled && Boolean(provider) && !activeCooldown;
        const stat = this.stats.get(memberStatsKey(group.id, member.id));
        return {
          memberId: member.id,
          providerId: member.providerId,
          model: member.model,
          healthy,
          ...(stat?.ewmaLatencyMs !== undefined ? { latencyMs: Math.round(stat.ewmaLatencyMs) } : {}),
          ...(activeCooldown ? { cooldownUntil: activeCooldown.until } : {}),
          recentRequests: stat?.recentRequests ?? 0,
          active: activeMemberId === member.id,
        };
      });

      return {
        ...group,
        virtualModelId: `${ROUTING_GROUP_MODEL_PREFIX}${group.id}`,
        ...(lastDecision ? { lastDecision } : {}),
        memberStats,
      };
    });
  }

  /** 返回最近若干次路由决策轨迹（最新在前）。 */
  getRecentDecisions(): readonly RoutingDecisionTrace[] {
    return [...this.traces];
  }

  /** 干跑模拟一次路由决策（供「测试路由」按钮使用，不修改轮询游标与统计状态）。 */
  testGroup(
    group: RoutingGroupConfig,
    getProvider: (providerId: string) => ProviderConfig | undefined,
    isCoolingDown: (providerId: string) => ProviderCooldownStatus | undefined,
    scope?: string,
  ): RoutingGroupTestResult {
    const resolution = this.resolveInternal(group, { getProvider, isCoolingDown, scope }, true);
    const top = resolution.candidates[0];
    if (!top) {
      return {
        ok: false,
        error:
          group.members.length === 0
            ? 'Routing group has no members configured'
            : 'No healthy or enabled provider available in routing group',
      };
    }
    const nowMs = this.now();
    const decision: RoutingDecisionTrace = {
      id: `route-test-${nowMs}-${++this.traceSeq}`,
      timestamp: nowMs,
      groupId: group.id,
      groupName: group.name,
      strategy: group.strategy,
      selectedProviderId: top.provider.id,
      selectedProviderName: top.provider.name,
      selectedModel: top.member.model,
      reason: top.reason,
      ...(top.cacheStickyHit ? { cacheStickyHit: true } : {}),
      ...(resolution.allCoolingDown ? { fallbackUsed: true } : {}),
    };
    return { ok: true, decision };
  }

  private resolveInternal(
    group: RoutingGroupConfig,
    context: RoutingResolutionContext,
    dryRun: boolean,
  ): RoutingMemberResolution {
    const nowMs = this.now();
    const skipped: SkippedRoutingMember[] = [];
    const healthy: {
      readonly member: RoutingGroupMember;
      readonly provider: ProviderConfig;
      readonly index: number;
    }[] = [];
    const cooled: {
      readonly member: RoutingGroupMember;
      readonly provider: ProviderConfig;
      readonly cooldown: ProviderCooldownStatus;
      readonly index: number;
    }[] = [];

    for (let i = 0; i < group.members.length; i++) {
      const member = group.members[i]!;
      if (member.disabled) {
        skipped.push({ member, reason: 'disabled' });
        continue;
      }
      const provider = context.getProvider(member.providerId);
      if (!provider) {
        skipped.push({ member, reason: 'provider not found' });
        continue;
      }
      const cooldown = context.isCoolingDown(provider.id);
      if (cooldown && cooldown.until > nowMs) {
        cooled.push({ member, provider, cooldown, index: i });
        continue;
      }
      healthy.push({ member, provider, index: i });
    }

    if (healthy.length === 0) {
      if (cooled.length === 0) {
        return { candidates: [], skipped, allCoolingDown: false };
      }
      const sortedCooled = [...cooled].sort(
        (a, b) => a.cooldown.until - b.cooldown.until || a.index - b.index,
      );
      const earliest = sortedCooled[0]!;
      for (let i = 1; i < sortedCooled.length; i++) {
        const entry = sortedCooled[i]!;
        skipped.push({
          member: entry.member,
          provider: entry.provider,
          reason: `cooling down (${entry.cooldown.reason})`,
          cooldownUntil: entry.cooldown.until,
        });
      }
      return {
        candidates: [
          {
            member: earliest.member,
            provider: earliest.provider,
            reason: 'all members cooling down (earliest thaw fallback)',
            cacheStickyHit: false,
          },
        ],
        skipped,
        allCoolingDown: true,
      };
    }

    for (const entry of cooled) {
      skipped.push({
        member: entry.member,
        provider: entry.provider,
        reason: `cooling down (${entry.cooldown.reason})`,
        cooldownUntil: entry.cooldown.until,
      });
    }

    let ordered: ResolvedRoutingCandidate[];
    switch (group.strategy) {
      case 'order': {
        ordered = healthy.map((entry) => ({
          member: entry.member,
          provider: entry.provider,
          reason: 'order priority',
          cacheStickyHit: false,
        }));
        break;
      }
      case 'rotate': {
        const trimmedScopeForRotate = context.scope?.trim();
        const stickyEntryForRotate =
          group.cacheSticky !== false && trimmedScopeForRotate
            ? this.sticky.get(stickyEntryKey(group.id, trimmedScopeForRotate))
            : undefined;
        const willHitSticky = Boolean(
          stickyEntryForRotate &&
            nowMs - stickyEntryForRotate.usedAt <= this.stickyTtlMs &&
            healthy.some((h) => h.member.id === stickyEntryForRotate.memberId),
        );
        const cursor = this.rotateCursors.get(group.id) ?? 0;
        const start = cursor % healthy.length;
        if (!dryRun && !willHitSticky) {
          this.rotateCursors.set(group.id, (start + 1) % healthy.length);
        }
        const rotated = [...healthy.slice(start), ...healthy.slice(0, start)];
        ordered = rotated.map((entry) => ({
          member: entry.member,
          provider: entry.provider,
          reason: 'round-robin rotation',
          cacheStickyHit: false,
        }));
        break;
      }
      case 'usage': {
        const sorted = [...healthy].sort((a, b) => {
          const reqA = this.stats.get(memberStatsKey(group.id, a.member.id))?.recentRequests ?? 0;
          const reqB = this.stats.get(memberStatsKey(group.id, b.member.id))?.recentRequests ?? 0;
          return reqA - reqB || a.index - b.index;
        });
        ordered = sorted.map((entry) => {
          const reqs = this.stats.get(memberStatsKey(group.id, entry.member.id))?.recentRequests ?? 0;
          return {
            member: entry.member,
            provider: entry.provider,
            reason: `lowest usage (${reqs} reqs)`,
            cacheStickyHit: false,
          };
        });
        break;
      }
      case 'pace': {
        const sorted = [...healthy].sort((a, b) => {
          const reqA = this.stats.get(memberStatsKey(group.id, a.member.id))?.recentRequests ?? 0;
          const reqB = this.stats.get(memberStatsKey(group.id, b.member.id))?.recentRequests ?? 0;
          const paceA = reqA / memberWeight(a.member);
          const paceB = reqB / memberWeight(b.member);
          if (Math.abs(paceA - paceB) > 1e-9) return paceA - paceB;
          return reqA - reqB || a.index - b.index;
        });
        ordered = sorted.map((entry) => {
          const reqs = this.stats.get(memberStatsKey(group.id, entry.member.id))?.recentRequests ?? 0;
          const w = memberWeight(entry.member);
          return {
            member: entry.member,
            provider: entry.provider,
            reason: `weighted pace (${(reqs / w).toFixed(2)})`,
            cacheStickyHit: false,
          };
        });
        break;
      }
      case 'smart':
      default: {
        const sorted = [...healthy].sort((a, b) => {
          const ewmaA = this.stats.get(memberStatsKey(group.id, a.member.id))?.ewmaLatencyMs;
          const ewmaB = this.stats.get(memberStatsKey(group.id, b.member.id))?.ewmaLatencyMs;
          const scoreA = smartScore(ewmaA, memberWeight(a.member));
          const scoreB = smartScore(ewmaB, memberWeight(b.member));
          if (Math.abs(scoreA - scoreB) > 1e-6) return scoreA - scoreB;
          return a.index - b.index;
        });
        ordered = sorted.map((entry) => {
          const ewma = this.stats.get(memberStatsKey(group.id, entry.member.id))?.ewmaLatencyMs;
          return {
            member: entry.member,
            provider: entry.provider,
            reason: ewma !== undefined ? `smart latency (${Math.round(ewma)}ms)` : 'smart baseline',
            cacheStickyHit: false,
          };
        });
        break;
      }
    }

    // 会话级 Prompt Cache 粘性保护：命中未过期且健康的原成员时置顶
    const trimmedScope = context.scope?.trim();
    if (group.cacheSticky !== false && trimmedScope) {
      const sKey = stickyEntryKey(group.id, trimmedScope);
      const entry = this.sticky.get(sKey);
      if (entry) {
        if (nowMs - entry.usedAt <= this.stickyTtlMs) {
          const idx = ordered.findIndex((c) => c.member.id === entry.memberId);
          if (idx >= 0) {
            const stickyCandidate = ordered[idx]!;
            ordered = [
              {
                ...stickyCandidate,
                reason: 'sticky prompt cache',
                cacheStickyHit: true,
              },
              ...ordered.slice(0, idx),
              ...ordered.slice(idx + 1),
            ];
          }
        } else if (!dryRun) {
          this.sticky.delete(sKey);
        }
      }
    }

    return {
      candidates: ordered,
      skipped,
      allCoolingDown: false,
    };
  }
}
