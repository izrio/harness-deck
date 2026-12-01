/**
 * 订阅额度查询的公共工具：解析凭据里的时间、归一百分比。
 * 各提供方服务（claude / antigravity / codebuddy）共用这些纯函数。
 */
import type { FetchLike } from '../providers/proxyFetch.ts';

export type Rec = Record<string, unknown>;

export interface QuotaServiceOptions {
  /** 环境变量（测试里可注入临时 HOME / 区域 / Cookie）。 */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly getHttpProxy?: () => string | undefined;
  /** 注入 fetch 实现（测试用），默认按宿主代理配置创建。 */
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  /** 可选：该账号槽位的 OAuth 凭据 JSON（用于判断 Antigravity 槽位是否已存在凭据状态）。 */
  readonly rawTokenJson?: string;
  /** 可选：解析后的底层 CLI 可执行文件路径（如 Antigravity 的 `agy`），用于通过官方 CLI 查询额度。 */
  readonly cliCommand?: string;
  /** 可选：注入 Antigravity CLI 额度查询命令执行器（测试用）。 */
  readonly runCliUsage?: (options: {
    readonly command: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly signal?: AbortSignal;
  }) => Promise<string | undefined>;
  /** 非敏感失败原因诊断回调（严禁包含任何 token / cookie / 认证头原文）。 */
  readonly onDebug?: (detail: string) => void;
}

export const rec = (value: unknown): Rec | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : undefined;

/** 把 epoch 秒 / 毫秒 / 纯数字时间戳字符串 / RFC3339（含纳秒）统一解析成 epoch ms。 */
export function parseEpochMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) return num < 1e12 ? num * 1000 : num;
    }
    // Antigravity 的 expiry 带纳秒（2026-11-19T23:22:39.239248724+08:00），V8 只认到毫秒，先截断。
    const normalized = trimmed.replace(/(\.\d{3})\d+/u, '$1');
    const parsed = Date.parse(normalized);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** 0–100 之间保留一位小数。 */
export function roundPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

/** 兼容 0–1 的比例与 0–100 的百分数。 */
export function normalizeUtilization(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined;
  return roundPercent(raw <= 1 ? raw * 100 : raw);
}
