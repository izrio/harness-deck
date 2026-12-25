/**
 * CodeBuddy 订阅额度（积分余额）：
 *
 * 1. 优先复用本机 CodeBuddy CLI 的 OAuth 登录凭据（`CodeBuddyExtension/Data/Public/auth/*.info`
 *    或由宿主传入的隔离账号槽位快照 `rawTokenJson`），通过 Bearer Token 调用官方计费接口：
 *    - 个人账号：`POST /v2/billing/meter/get-user-resource`
 *    - 企业账号：`POST /v2/billing/meter/get-enterprise-user-usage`（失败时回退 `get-user-resource`）
 * 2. 同时兼容用户手动配置的控制台 Cookie（`CODEBUDDY_COOKIE` 或 `<configDir>/usage-cookie`），
 *    在 OAuth 凭据不可用/已加密时作为兜底，或在显式配置 Cookie 时优先尝试。
 * 3. 多账号严格隔离：传入 `rawTokenJson`（含空串）或设置 `CODEBUDDY_CONFIG_DIR` 时绝不回退读取
 *    全局磁盘凭据或默认 `~/.codebuddy/usage-cookie`，防止串号。
 */
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { QuotaView, QuotaWindowView } from '@harness-deck/shared';
import { readCodebuddyDiskAuthSnapshot } from '../accounts/AccountIsolation.ts';
import { createProxyAwareFetch, type FetchLike } from '../providers/proxyFetch.ts';
import { normalizeUtilization, parseEpochMs, rec, roundPercent, type QuotaServiceOptions, type Rec } from './util.ts';

const DOMESTIC_BASE = 'https://www.codebuddy.cn';
const INTERNATIONAL_BASE = 'https://www.codebuddy.ai';
/** 国内 / iOA 区域的官方网关（`product.internal.json` / `product.ioa.json`）。 */
const INTERNAL_BASE = 'https://copilot.tencent.com';
/** 计费网关要求浏览器 UA，部分接口对默认 UA 会直接 401。 */
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const CODEBUDDY_CACHE_MS = 300_000;
const TIMEOUT_MS = 10_000;
const PREFERRED_AUTH_FILE = 'Tencent-Cloud.coding-copilot.info';

const cache = new Map<string, { readonly at: number; readonly value: QuotaView }>();
const inFlight = new Map<string, Promise<QuotaView | undefined>>();
const MAX_CACHE_ENTRIES = 64;

function setCacheEntry(key: string, value: QuotaView, at: number): void {
  for (const [entryKey, entry] of cache) {
    if (at - entry.at >= CODEBUDDY_CACHE_MS) {
      cache.delete(entryKey);
    }
  }
  cache.delete(key);
  while (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
  cache.set(key, { at, value });
}

export function clearCodebuddyQuotaCache(): void {
  cache.clear();
  inFlight.clear();
}

export interface CodebuddyAuthInfo {
  readonly accessToken?: string;
  readonly tokenEncrypted?: boolean;
  readonly uid?: string;
  readonly enterpriseId?: string;
  readonly domain?: string;
  readonly idSource?: string;
  readonly authMethod?: string;
  readonly accountType?: string;
  readonly identity?: string;
  readonly expiresAt?: number;
}

interface CodebuddyOAuthAuth {
  readonly kind: 'oauth';
  readonly accessToken: string;
  readonly uid?: string;
  readonly enterpriseId?: string;
  readonly domain?: string;
  readonly idSource?: string;
  readonly authMethod?: string;
  readonly expiresAt?: number;
}

interface CodebuddyCookieAuth {
  readonly kind: 'cookie';
  readonly cookie: string;
  readonly explicitEnv: boolean;
}

type CodebuddyAuth = CodebuddyOAuthAuth | CodebuddyCookieAuth;

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * 解析 CodeBuddy 计费接口时间戳：
 * - 腾讯云国内接口常返回不带时区的北京时间字符串 `YYYY-MM-DD HH:mm:ss`（与同响应里的 epoch ms `DeductionEndTime` 对齐 `+08:00`）；
 * - 其余数值/ISO/RFC3339 交给通用 `parseEpochMs`。
 */
function parseCodebuddyEpochMs(raw: unknown): number | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const cstMatch = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/u.exec(trimmed);
    if (cstMatch) {
      const normalized = `${cstMatch[1]}T${cstMatch[2]!.replace(/(\.\d{3})\d+/u, '$1')}+08:00`;
      const parsed = Date.parse(normalized);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return parseEpochMs(raw);
}

/** 解析单个 `.info` 会话文件内容，提取非敏感元数据与明文 `accessToken`（若存在）。 */
function parseSingleAuthInfo(rawText: string): CodebuddyAuthInfo | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  const root = rec(parsed);
  if (!root) return undefined;
  const auth = rec(root.auth);
  const account = rec(root.account);
  if (!auth && !account) return undefined;

  const rawToken = auth?.accessToken ?? auth?.access_token;
  const accessToken = nonEmptyString(rawToken);
  const tokenEncrypted = !accessToken && rawToken !== undefined && rawToken !== null && typeof rawToken === 'object';
  const uid = nonEmptyString(account?.uid) ?? nonEmptyString(account?.userId) ?? nonEmptyString(account?.user_id);
  const enterpriseId =
    nonEmptyString(account?.enterpriseId) ?? nonEmptyString(account?.enterprise_id);
  const domain = nonEmptyString(auth?.domain) ?? nonEmptyString(account?.domain);
  const idSource = nonEmptyString(account?.idSource) ?? nonEmptyString(account?.id_source);
  const authMethod = nonEmptyString(auth?.method);
  const accountType = nonEmptyString(account?.type) ?? nonEmptyString(account?.accountType);
  const identity =
    nonEmptyString(account?.email) ??
    nonEmptyString(account?.nickname) ??
    nonEmptyString(account?.nickName) ??
    nonEmptyString(account?.username) ??
    nonEmptyString(account?.name) ??
    nonEmptyString(account?.phoneNumber);
  const expiresAt = parseCodebuddyEpochMs(auth?.expiresAt ?? auth?.expires_at);

  return {
    ...(accessToken ? { accessToken } : {}),
    ...(tokenEncrypted ? { tokenEncrypted: true } : {}),
    ...(uid ? { uid } : {}),
    ...(enterpriseId ? { enterpriseId } : {}),
    ...(domain ? { domain } : {}),
    ...(idSource ? { idSource } : {}),
    ...(authMethod ? { authMethod } : {}),
    ...(accountType ? { accountType } : {}),
    ...(identity ? { identity } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

/**
 * 从 CodeBuddy 槽位快照（`{ files: { '*.info': '...' } }`）或单个 `.info` JSON 字符串中提取会话信息。
 * 供额度查询与账号状态巡检共用。
 */
export function extractCodebuddyAuthInfo(rawTokenJson: string): CodebuddyAuthInfo | undefined {
  const trimmed = rawTokenJson.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const root = rec(parsed);
  if (!root) return undefined;

  const files = rec(root.files);
  if (files) {
    const entries = Object.entries(files).filter(([, val]) => typeof val === 'string' && val.trim().length > 0) as [
      string,
      string,
    ][];
    if (entries.length === 0) return undefined;
    // 优先正式 CodeBuddy CLI 凭据文件，其次选择含可用明文 token 且过期时间最晚的条目
    entries.sort(([a], [b]) => (a === PREFERRED_AUTH_FILE ? -1 : b === PREFERRED_AUTH_FILE ? 1 : a.localeCompare(b)));
    let best: CodebuddyAuthInfo | undefined;
    for (const [name, content] of entries) {
      const info = parseSingleAuthInfo(content);
      if (!info) continue;
      if (name === PREFERRED_AUTH_FILE && info.accessToken) return info;
      if (!best) {
        best = info;
        continue;
      }
      if (!best.accessToken && info.accessToken) {
        best = info;
        continue;
      }
      if (best.accessToken && info.accessToken && (info.expiresAt ?? 0) > (best.expiresAt ?? 0)) {
        best = info;
      }
    }
    return best;
  }

  return parseSingleAuthInfo(trimmed);
}

/** Linux 环境下兼容检查 `~/.config/CodeBuddyExtension/Data/Public/auth/*.info`。 */
async function readLinuxConfigAuthSnapshot(
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined;
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const dir = join(home, '.config', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return undefined;
  }
  const entrySet = new Set(entries);
  const files: Record<string, string> = {};
  for (const name of entries) {
    if (!name.endsWith('.info') || entrySet.has(`${name}.logged-out`)) continue;
    const content = await readFile(join(dir, name), 'utf8').catch(() => undefined);
    if (content?.trim()) files[name] = content;
  }
  return Object.keys(files).length > 0 ? JSON.stringify({ files }) : undefined;
}

async function readOAuthAuth(
  options: QuotaServiceOptions,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly auth?: CodebuddyOAuthAuth; readonly encrypted?: boolean }> {
  let snapshot: string | undefined;
  if (options.rawTokenJson !== undefined) {
    snapshot = options.rawTokenJson.trim() || undefined;
  } else if (!env.CODEBUDDY_CONFIG_DIR?.trim()) {
    snapshot =
      (await readCodebuddyDiskAuthSnapshot(env)) ??
      (await readLinuxConfigAuthSnapshot(env));
  }
  if (!snapshot) return {};

  const info = extractCodebuddyAuthInfo(snapshot);
  if (!info) return {};
  if (!info.accessToken) {
    return info.tokenEncrypted ? { encrypted: true } : {};
  }
  return {
    auth: {
      kind: 'oauth',
      accessToken: info.accessToken,
      ...(info.uid ? { uid: info.uid } : {}),
      ...(info.enterpriseId ? { enterpriseId: info.enterpriseId } : {}),
      ...(info.domain ? { domain: info.domain } : {}),
      ...(info.idSource ? { idSource: info.idSource } : {}),
      ...(info.authMethod ? { authMethod: info.authMethod } : {}),
      ...(info.expiresAt !== undefined ? { expiresAt: info.expiresAt } : {}),
    },
  };
}

/** 环境变量优先，其次当前账号配置目录里的 cookie 文件（独立隔离账号绝不回退默认 `~/.codebuddy/usage-cookie` 以免串号）；裸值自动补 `session=`。 */
async function readCookie(env: Readonly<Record<string, string | undefined>>): Promise<CodebuddyCookieAuth | undefined> {
  const fromEnv = env.CODEBUDDY_COOKIE?.trim();
  let raw = fromEnv;
  if (!raw) {
    const customDir = env.CODEBUDDY_CONFIG_DIR?.trim();
    const cookiePath = customDir
      ? join(customDir, 'usage-cookie')
      : join(env.HOME ?? env.USERPROFILE ?? homedir(), '.codebuddy', 'usage-cookie');
    raw = await readFile(cookiePath, 'utf8')
      .then((text) => text.trim())
      .catch(() => undefined);
  }
  if (!raw) return undefined;
  return {
    kind: 'cookie',
    cookie: raw.includes('=') ? raw : `session=${raw}`,
    explicitEnv: Boolean(fromEnv),
  };
}

function normalizeOrigin(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(/^https?:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function baseUrls(env: Readonly<Record<string, string | undefined>>, auth: CodebuddyAuth): string[] {
  const explicit = env.CODEBUDDY_BASE_URL?.trim();
  if (explicit) return [explicit.replace(/\/+$/u, '')];

  const list: string[] = [];
  if (auth.kind === 'oauth') {
    const normalizedDomain = normalizeOrigin(auth.domain);
    if (normalizedDomain) {
      const host = new URL(normalizedDomain).hostname.toLowerCase();
      if (host === 'www.codebuddy.ai' || host.endsWith('.codebuddy.ai')) {
        list.push(normalizedDomain);
      } else if (host === 'copilot.tencent.com') {
        list.push(INTERNAL_BASE, DOMESTIC_BASE);
      } else if (host.endsWith('.codebuddy.cn') || host === 'codebuddy.cn' || host.endsWith('.workbuddy.cn')) {
        list.push(normalizedDomain, INTERNAL_BASE);
      } else {
        list.push(INTERNAL_BASE, normalizedDomain, DOMESTIC_BASE);
      }
      return [...new Set(list)];
    }
  }

  const internetEnv = (env.CODEBUDDY_INTERNET_ENVIRONMENT ?? '').trim().toLowerCase();
  if (internetEnv === 'external') {
    list.push(INTERNATIONAL_BASE, DOMESTIC_BASE);
  } else if (internetEnv === 'ioa') {
    list.push(INTERNAL_BASE, DOMESTIC_BASE);
  } else if (auth.kind === 'oauth') {
    list.push(DOMESTIC_BASE, INTERNAL_BASE, INTERNATIONAL_BASE);
  } else {
    list.push(DOMESTIC_BASE, INTERNATIONAL_BASE);
  }
  return [...new Set(list)];
}

function buildHeaders(auth: CodebuddyAuth): Record<string, string> {
  if (auth.kind === 'cookie') {
    return {
      accept: 'application/json',
      cookie: auth.cookie,
      'user-agent': BROWSER_UA,
      'content-type': 'application/json',
    };
  }
  const h: Record<string, string> = {
    accept: 'application/json',
    authorization: `Bearer ${auth.accessToken}`,
    'user-agent': BROWSER_UA,
    'content-type': 'application/json',
  };
  if (auth.uid) h['x-user-id'] = auth.uid;
  if (auth.enterpriseId) h['x-enterprise-id'] = auth.enterpriseId;
  if (auth.domain) h['x-domain'] = auth.domain;
  if (auth.authMethod) h['x-auth-method'] = auth.authMethod;
  if (auth.idSource) h['x-id-source'] = auth.idSource;
  return h;
}

/** 兼容数字、数字字符串与 `{ Precise: "..." }` 嵌套高精度对象。 */
function readNumericValue(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  }
  const obj = rec(raw);
  if (obj) {
    return readNumericValue(obj.Precise ?? obj.precise ?? obj.value ?? obj.Value);
  }
  return undefined;
}

function pickNumber(source: Rec | undefined, keys: readonly string[]): number | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = readNumericValue(source[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function pickSignedNumber(source: Rec | undefined, keys: readonly string[]): number | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const raw = source[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = Number(raw.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function pickEpoch(source: Rec | undefined, ...keys: readonly string[]): number | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const parsed = parseCodebuddyEpochMs(source[key]);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function roundAmount(value: number): number {
  const clamped = Math.max(0, value);
  return Math.round(clamped * 10) / 10;
}

interface ParsedCreditMetrics {
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly totalAmount?: number;
  readonly usedAmount?: number;
  readonly remainingAmount?: number;
}

/** 一组用量里的百分比与绝对积分数：优先保留精确的剩余/总量/已用积分，并换算已用/剩余百分比。 */
function readMetrics(source: Rec): ParsedCreditMetrics | undefined {
  const direct = normalizeUtilization(
    source.usedPercent ?? source.used_percent ?? source.usagePercent ?? source.usage_percent ?? source.percent ?? source.utilization,
  );
  // 企业版不限额（limitNum === -1）
  const signedLimit = pickSignedNumber(source, ['limitNum', 'limit_num']);
  const total = pickNumber(source, [
    'total',
    'totalCredits',
    'total_credits',
    'quota',
    'limit',
    'limitNum',
    'limit_num',
    'totalQuota',
    'total_amount',
    'totalPoints',
    'total_points',
    'TotalCapacity',
    'CapacitySizePrecise',
    'CapacitySize',
    'CycleCapacitySizePrecise',
    'CycleCapacitySize',
  ]);
  const used = pickNumber(source, [
    'used',
    'usedCredits',
    'used_credits',
    'usage',
    'usedQuota',
    'used_amount',
    'usedPoints',
    'used_points',
    'usedNum',
    'used_num',
    'total_used',
    'credit',
    'CapacityUsedPrecise',
    'CapacityUsed',
    'CycleCapacityUsedPrecise',
    'CycleCapacityUsed',
  ]);
  const remaining = pickNumber(source, [
    'remaining',
    'remainingCredits',
    'remaining_credits',
    'left',
    'available',
    'remain',
    'Remain',
    'balance',
    'credits',
    'points',
    'remainingPoints',
    'remaining_points',
    'total_remain',
    'CycleRemainCapacity',
    'CapacityRemainPrecise',
    'CapacityRemain',
    'CycleCapacityRemainPrecise',
    'CycleCapacityRemain',
  ]);

  if (signedLimit === -1) {
    return {
      usedPercent: 0,
      remainingPercent: 100,
      ...(used !== undefined ? { usedAmount: roundAmount(used) } : {}),
    };
  }

  if (total !== undefined && total > 0) {
    if (used !== undefined) {
      const usedPercent = direct ?? roundPercent((used / total) * 100);
      const computedRemaining = remaining ?? Math.max(0, total - used);
      return {
        usedPercent,
        remainingPercent: roundPercent(100 - usedPercent),
        totalAmount: roundAmount(total),
        usedAmount: roundAmount(used),
        remainingAmount: roundAmount(computedRemaining),
      };
    }
    if (remaining !== undefined) {
      const usedPercent = direct ?? roundPercent((1 - remaining / total) * 100);
      const computedUsed = Math.max(0, total - remaining);
      return {
        usedPercent,
        remainingPercent: roundPercent(100 - usedPercent),
        totalAmount: roundAmount(total),
        usedAmount: roundAmount(computedUsed),
        remainingAmount: roundAmount(remaining),
      };
    }
    if (direct !== undefined) {
      const computedUsed = roundAmount((total * direct) / 100);
      const computedRemaining = roundAmount(Math.max(0, total - computedUsed));
      return {
        usedPercent: direct,
        remainingPercent: roundPercent(100 - direct),
        totalAmount: roundAmount(total),
        usedAmount: computedUsed,
        remainingAmount: computedRemaining,
      };
    }
    return undefined;
  }

  if (direct !== undefined) {
    return {
      usedPercent: direct,
      remainingPercent: roundPercent(100 - direct),
      ...(used !== undefined ? { usedAmount: roundAmount(used) } : {}),
      ...(remaining !== undefined ? { remainingAmount: roundAmount(remaining) } : {}),
    };
  }

  if (remaining !== undefined) {
    if (used !== undefined && used + remaining > 0) {
      const inferredTotal = used + remaining;
      const usedPercent = roundPercent((used / inferredTotal) * 100);
      return {
        usedPercent,
        remainingPercent: roundPercent(100 - usedPercent),
        totalAmount: roundAmount(inferredTotal),
        usedAmount: roundAmount(used),
        remainingAmount: roundAmount(remaining),
      };
    }
    const remainingPercent = remaining > 0 ? 100 : 0;
    return {
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      remainingAmount: roundAmount(remaining),
    };
  }

  return undefined;
}

function windowFrom(source: Rec, label: string, now: number, skipExpired: boolean): QuotaWindowView | undefined {
  const metrics = readMetrics(source);
  if (!metrics) return undefined;
  const resetsAt = pickEpoch(
    source,
    'resetTime',
    'reset_at',
    'resetAt',
    'cycleResetTime',
    'cycle_reset_time',
    'CycleEndTime',
    'DeductionEndTime',
    'expire',
    'expiresAt',
    'expire_time',
    'expires_at',
    'ExpiredTime',
    'endTime',
    'end_time',
  );
  if (skipExpired && resetsAt !== undefined && resetsAt <= now) return undefined;
  return {
    kind: 'cycle',
    label,
    usedPercent: metrics.usedPercent,
    remainingPercent: metrics.remainingPercent,
    ...(metrics.remainingAmount !== undefined ? { remainingAmount: metrics.remainingAmount } : {}),
    ...(metrics.totalAmount !== undefined ? { totalAmount: metrics.totalAmount } : {}),
    ...(metrics.usedAmount !== undefined ? { usedAmount: metrics.usedAmount } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

function readName(source: Rec): string {
  for (const key of [
    'name',
    'packageName',
    'package_name',
    'PackageName',
    'SubProductName',
    'PackageCode',
    'ProductName',
    'title',
    'displayName',
    'display_name',
  ]) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

interface ResourceContainer {
  readonly accounts: readonly unknown[];
  readonly totalDosage?: number;
}

/** 定位 `/v2/billing/meter/get-user-resource` 返回的资源包数组与汇总字段。 */
function findUserResourceContainer(json: Rec): ResourceContainer | undefined {
  const data = rec(json.data);
  const candidates: Array<Rec | undefined> = [
    rec(rec(data?.Response)?.Data),
    rec(data?.Data),
    data,
    rec(rec(json.Response)?.Data),
    json,
  ];
  for (const container of candidates) {
    if (!container) continue;
    const rawAccounts = container.Accounts ?? container.accounts;
    if (!Array.isArray(rawAccounts)) continue;
    // 兼容部分结构将 Packages 嵌套在 Accounts[i].Packages 中
    const flattened: unknown[] = [];
    for (const entry of rawAccounts) {
      const entryRec = rec(entry);
      const nestedPackages = entryRec?.Packages ?? entryRec?.packages;
      if (Array.isArray(nestedPackages)) {
        flattened.push(...nestedPackages);
      } else {
        flattened.push(entry);
      }
    }
    const totalDosage = pickNumber(container, ['TotalDosage', 'totalDosage', 'total_dosage']);
    return {
      accounts: flattened,
      ...(totalDosage !== undefined ? { totalDosage } : {}),
    };
  }
  return undefined;
}

interface AggregatedPack {
  readonly label: string;
  isCycle: boolean;
  total: number;
  used: number;
  remaining: number;
  resetsAt?: number;
}

/**
 * 解析腾讯云 CodeBuddy `get-user-resource` 响应：
 * - 过滤已用完/已过期/非激活条目（`Status !== 0` 或已过到期时间）；
 * - 月度周期包（`CapacityType === 4`）优先读取 `CycleCapacity*Precise`，一次性/签到赠送包优先读取 `Capacity*Precise`；
 * - 汇总全部有效资源包作为主积分账户（`label: ''`），并按资源包名归并生成明细行（避免多个同名签到包互相覆盖）。
 */
function readUserResourceWindows(json: Rec, now: number): QuotaWindowView[] | undefined {
  const container = findUserResourceContainer(json);
  if (!container) return undefined;

  let grandTotal = 0;
  let grandUsed = 0;
  let grandRemaining = 0;
  let activeCount = 0;
  let earliestCycleReset: number | undefined;
  let earliestAnyReset: number | undefined;
  const groups = new Map<string, AggregatedPack>();

  for (const rawItem of container.accounts) {
    const item = rec(rawItem);
    if (!item) continue;

    // 腾讯云资源包状态：0=生效中，其余（1=待生效、2=已过期、3=已用完/已失效等）跳过
    const status = pickSignedNumber(item, ['Status', 'status']);
    if (status !== undefined && status !== 0) continue;

    const expiredAt = pickEpoch(item, 'ExpiredTime', 'expiredTime', 'expired_time');
    if (expiredAt !== undefined && expiredAt <= now) continue;

    const capacityType = pickSignedNumber(item, ['CapacityType', 'capacityType']);
    const isCycle = capacityType === 4;

    const cycleTotal = pickNumber(item, ['CycleCapacitySizePrecise', 'CycleCapacitySize', 'CycleTotalCapacity']);
    const cycleRemaining = pickNumber(item, ['CycleCapacityRemainPrecise', 'CycleCapacityRemain', 'CycleRemainCapacity']);
    const cycleUsed = pickNumber(item, ['CycleCapacityUsedPrecise', 'CycleCapacityUsed']);

    const overallTotal = pickNumber(item, ['CapacitySizePrecise', 'CapacitySize', 'TotalCapacity', 'total', 'totalCredits']);
    const overallRemaining = pickNumber(item, ['CapacityRemainPrecise', 'CapacityRemain', 'Remain', 'remaining', 'balance']);
    const overallUsed = pickNumber(item, ['CapacityUsedPrecise', 'CapacityUsed', 'used', 'usedCredits']);

    // 周期包优先取当期周期字段；若周期容量缺失或为 0 但总容量 > 0，回退总容量字段以免跨周期误报归零
    const useCycleFields = isCycle && ((cycleTotal !== undefined && cycleTotal > 0) || (overallTotal === undefined && cycleRemaining !== undefined));
    let total = useCycleFields ? cycleTotal : (overallTotal ?? cycleTotal);
    let remaining = useCycleFields ? (cycleRemaining ?? overallRemaining) : (overallRemaining ?? cycleRemaining);
    let used = useCycleFields ? (cycleUsed ?? overallUsed) : (overallUsed ?? cycleUsed);

    if (total === undefined && used !== undefined && remaining !== undefined) {
      total = used + remaining;
    }
    if (total !== undefined && remaining !== undefined && used === undefined) {
      used = Math.max(0, total - remaining);
    }
    if (total !== undefined && used !== undefined && remaining === undefined) {
      remaining = Math.max(0, total - used);
    }
    if (total === undefined && remaining === undefined) continue;

    const resetsAt = isCycle
      ? pickEpoch(item, 'CycleEndTime', 'cycleEndTime', 'DeductionEndTime', 'deductionEndTime', 'ExpiredTime', 'expiredTime')
      : pickEpoch(item, 'DeductionEndTime', 'deductionEndTime', 'CycleEndTime', 'cycleEndTime', 'ExpiredTime', 'expiredTime');
    if (resetsAt !== undefined && resetsAt <= now) continue;

    const itemTotal = total ?? remaining ?? 0;
    const itemRemaining = remaining ?? Math.max(0, itemTotal - (used ?? 0));
    const itemUsed = used ?? Math.max(0, itemTotal - itemRemaining);

    activeCount += 1;
    grandTotal += itemTotal;
    grandUsed += itemUsed;
    grandRemaining += itemRemaining;
    if (resetsAt !== undefined) {
      earliestAnyReset = earliestAnyReset === undefined ? resetsAt : Math.min(earliestAnyReset, resetsAt);
      if (isCycle) {
        earliestCycleReset = earliestCycleReset === undefined ? resetsAt : Math.min(earliestCycleReset, resetsAt);
      }
    }

    const label = readName(item);
    if (label) {
      const existing = groups.get(label);
      if (existing) {
        existing.isCycle = existing.isCycle || isCycle;
        existing.total += itemTotal;
        existing.used += itemUsed;
        existing.remaining += itemRemaining;
        if (resetsAt !== undefined) {
          existing.resetsAt = existing.resetsAt === undefined ? resetsAt : Math.min(existing.resetsAt, resetsAt);
        }
      } else {
        groups.set(label, {
          label,
          isCycle,
          total: itemTotal,
          used: itemUsed,
          remaining: itemRemaining,
          ...(resetsAt !== undefined ? { resetsAt } : {}),
        });
      }
    }
  }

  if (activeCount === 0) {
    if (container.totalDosage !== undefined) {
      const remainingPercent = container.totalDosage > 0 ? 100 : 0;
      return [
        {
          kind: 'cycle',
          label: '',
          usedPercent: 100 - remainingPercent,
          remainingPercent,
          remainingAmount: roundAmount(container.totalDosage),
        },
      ];
    }
    return [];
  }

  const grandUsedPercent = grandTotal > 0 ? roundPercent((grandUsed / grandTotal) * 100) : grandRemaining > 0 ? 0 : 100;
  const primaryReset = earliestCycleReset ?? earliestAnyReset;
  const windows: QuotaWindowView[] = [
    {
      kind: 'cycle',
      label: '',
      usedPercent: grandUsedPercent,
      remainingPercent: roundPercent(100 - grandUsedPercent),
      remainingAmount: roundAmount(grandRemaining),
      ...(grandTotal > 0 ? { totalAmount: roundAmount(grandTotal) } : {}),
      usedAmount: roundAmount(grandUsed),
      ...(primaryReset !== undefined ? { resetsAt: primaryReset } : {}),
    },
  ];

  const sortedGroups = [...groups.values()].sort((a, b) => {
    if (a.isCycle !== b.isCycle) return a.isCycle ? -1 : 1;
    return b.remaining - a.remaining;
  });

  for (const pack of sortedGroups) {
    const usedPercent = pack.total > 0 ? roundPercent((pack.used / pack.total) * 100) : pack.remaining > 0 ? 0 : 100;
    windows.push({
      kind: 'cycle',
      label: pack.label,
      usedPercent,
      remainingPercent: roundPercent(100 - usedPercent),
      remainingAmount: roundAmount(pack.remaining),
      ...(pack.total > 0 ? { totalAmount: roundAmount(pack.total) } : {}),
      usedAmount: roundAmount(pack.used),
      ...(pack.resetsAt !== undefined ? { resetsAt: pack.resetsAt } : {}),
    });
  }

  return windows;
}

/**
 * 宽容解析计费响应：
 * 1. 优先识别官方 `get-user-resource` 的 `Accounts` 资源包清单并按有效包聚合；
 * 2. 回退兼容企业版 `get-enterprise-user-usage` 及顶层/`data` 扁平字段与 `packages`/`periods`/`resources`/`Packages` 列表。
 */
export function parseCodebuddyUsageResponse(json: Rec, now: number): QuotaWindowView[] {
  const code = pickSignedNumber(json, ['code']);
  if (code !== undefined && code !== 0) return [];

  const resourceWindows = readUserResourceWindows(json, now);
  if (resourceWindows !== undefined) return resourceWindows;

  const roots: Rec[] = [json];
  const data = json.data;
  if (Array.isArray(data)) {
    for (const item of data) {
      const r = rec(item);
      if (r) roots.push(r);
    }
  } else {
    const r = rec(data);
    if (r) roots.push(r);
  }

  const seen = new Set<string>();
  const windows: QuotaWindowView[] = [];
  const add = (w: QuotaWindowView | undefined) => {
    if (!w || seen.has(w.label)) return;
    seen.add(w.label);
    windows.push(w);
  };

  for (const root of roots) add(windowFrom(root, '', now, false));
  for (const root of roots) {
    for (const key of ['packages', 'Packages', 'periods', 'resources']) {
      const list = root[key];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const r = rec(item);
        if (!r) continue;
        add(windowFrom(r, readName(r), now, true));
      }
    }
  }
  return windows;
}

function extractEnterpriseId(raw: unknown): string | undefined {
  const o = rec(raw);
  if (!o) return undefined;
  for (const key of ['enterpriseId', 'enterprise_id']) {
    const value = nonEmptyString(o[key]);
    if (value) return value;
  }
  const first = Array.isArray(o.data) ? rec(o.data[0]) : undefined;
  for (const key of ['enterpriseId', 'enterprise_id', 'id']) {
    const value = nonEmptyString(first?.[key]);
    if (value) return value;
  }
  return nonEmptyString(o.id);
}

interface EndpointAttemptResult {
  readonly view?: QuotaView;
  readonly unauthorized?: boolean;
  readonly debug?: string;
}

async function postUsageEndpoint(
  fetchFn: FetchLike,
  url: string,
  auth: CodebuddyAuth,
  body: Record<string, unknown>,
  now: number,
): Promise<EndpointAttemptResult> {
  try {
    const response = await fetchFn(url, {
      method: 'POST',
      headers: buildHeaders(auth),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return {
        unauthorized: response.status === 401 || response.status === 403,
        debug: `${auth.kind}-http-${response.status}`,
      };
    }
    const json = rec(await response.json());
    if (!json) return { debug: `${auth.kind}-invalid-json` };
    const code = pickSignedNumber(json, ['code']);
    if (code !== undefined && code !== 0) {
      return { debug: `${auth.kind}-api-code-${code}` };
    }
    const windows = parseCodebuddyUsageResponse(json, now);
    if (windows.length === 0) return { debug: `${auth.kind}-empty-windows` };
    return { view: { mode: 'credits', windows, queriedAt: now } };
  } catch (error) {
    const code = (error as { code?: unknown; name?: unknown } | undefined)?.code ?? (error as { name?: unknown } | undefined)?.name;
    return { debug: `${auth.kind}-fetch-error${typeof code === 'string' && code ? `-${code}` : ''}` };
  }
}

async function queryBaseWithOAuth(
  fetchFn: FetchLike,
  base: string,
  auth: CodebuddyOAuthAuth,
  now: number,
  onDebug?: (detail: string) => void,
): Promise<QuotaView | undefined> {
  if (auth.enterpriseId) {
    const entBody: Record<string, unknown> = {
      enterpriseId: auth.enterpriseId,
      ...(auth.uid ? { uid: auth.uid } : {}),
    };
    const entV2 = await postUsageEndpoint(fetchFn, `${base}/v2/billing/meter/get-enterprise-user-usage`, auth, entBody, now);
    if (entV2.view) return entV2.view;
    if (entV2.debug) onDebug?.(entV2.debug);
    if (entV2.unauthorized) return undefined;

    const userRes = await postUsageEndpoint(fetchFn, `${base}/v2/billing/meter/get-user-resource`, auth, {}, now);
    if (userRes.view) return userRes.view;
    if (userRes.debug) onDebug?.(userRes.debug);
    if (userRes.unauthorized) return undefined;

    const entV1 = await postUsageEndpoint(fetchFn, `${base}/billing/meter/get-enterprise-user-usage`, auth, entBody, now);
    if (entV1.view) return entV1.view;
    if (entV1.debug) onDebug?.(entV1.debug);
    return undefined;
  }

  // 个人账号主路径：1 次请求直出全部有效积分与资源包明细
  const userResV2 = await postUsageEndpoint(fetchFn, `${base}/v2/billing/meter/get-user-resource`, auth, {}, now);
  if (userResV2.view) return userResV2.view;
  if (userResV2.debug) onDebug?.(userResV2.debug);
  if (userResV2.unauthorized) return undefined;

  const userResV1 = await postUsageEndpoint(fetchFn, `${base}/billing/meter/get-user-resource`, auth, {}, now);
  if (userResV1.view) return userResV1.view;
  if (userResV1.debug) onDebug?.(userResV1.debug);
  return undefined;
}

async function queryBaseWithCookie(
  fetchFn: FetchLike,
  base: string,
  auth: CodebuddyCookieAuth,
  now: number,
  onDebug?: (detail: string) => void,
): Promise<QuotaView | undefined> {
  // 1. 优先尝试个人版资源包接口
  const userRes = await postUsageEndpoint(fetchFn, `${base}/v2/billing/meter/get-user-resource`, auth, {}, now);
  if (userRes.view) return userRes.view;
  if (userRes.unauthorized) {
    if (userRes.debug) onDebug?.(userRes.debug);
    return undefined;
  }

  // 2. 回退企业控制台账号发现 + 企业用量接口
  let enterpriseId: string | undefined;
  try {
    const response = await fetchFn(`${base}/console/accounts`, {
      method: 'GET',
      headers: buildHeaders(auth),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) {
      enterpriseId = extractEnterpriseId(await response.json());
    } else {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403) {
        onDebug?.(`cookie-http-${response.status}`);
        return undefined;
      }
    }
  } catch {
    // 企业列表只是补充信息，失败时继续用不带 enterpriseId 的请求
  }

  const entBody: Record<string, unknown> = enterpriseId ? { enterpriseId } : {};
  const entV1 = await postUsageEndpoint(fetchFn, `${base}/billing/meter/get-enterprise-user-usage`, auth, entBody, now);
  if (entV1.view) return entV1.view;
  if (entV1.unauthorized) {
    if (entV1.debug) onDebug?.(entV1.debug);
    return undefined;
  }

  const entV2 = await postUsageEndpoint(fetchFn, `${base}/v2/billing/meter/get-enterprise-user-usage`, auth, entBody, now);
  if (entV2.view) return entV2.view;
  if (entV2.debug) onDebug?.(entV2.debug);
  else if (entV1.debug) onDebug?.(entV1.debug);
  else if (userRes.debug) onDebug?.(userRes.debug);
  return undefined;
}

function cacheKeyFor(candidates: readonly CodebuddyAuth[], env: Readonly<Record<string, string | undefined>>): string {
  const parts = candidates.map((c) =>
    c.kind === 'oauth'
      ? `oauth:${c.accessToken}:${c.enterpriseId ?? ''}:${c.domain ?? ''}`
      : `cookie:${c.cookie}`,
  );
  return `${parts.join('|')}|${env.CODEBUDDY_BASE_URL ?? ''}|${env.CODEBUDDY_INTERNET_ENVIRONMENT ?? ''}`;
}

/** 查询 CodeBuddy 订阅额度；无可用凭据或所有区域都查不到时返回 undefined。 */
export async function queryCodebuddyQuota(options: QuotaServiceOptions = {}): Promise<QuotaView | undefined> {
  const now = options.now ?? Date.now;
  const env = options.env ?? process.env;
  const [oauthResult, cookieAuth] = await Promise.all([readOAuthAuth(options, env), readCookie(env)]);

  const candidates: CodebuddyAuth[] = [];
  if (cookieAuth?.explicitEnv) {
    candidates.push(cookieAuth);
    if (oauthResult.auth) candidates.push(oauthResult.auth);
  } else {
    if (oauthResult.auth) candidates.push(oauthResult.auth);
    if (cookieAuth) candidates.push(cookieAuth);
  }

  if (candidates.length === 0) {
    options.onDebug?.(oauthResult.encrypted ? 'oauth-token-encrypted' : 'credentials-missing');
    return undefined;
  }

  const key = cacheKeyFor(candidates, env);
  const cached = cache.get(key);
  if (cached) {
    if (now() - cached.at < CODEBUDDY_CACHE_MS) return cached.value;
    cache.delete(key);
  }

  const running = inFlight.get(key);
  if (running) return running;

  const fetchFn = options.fetchImpl ?? createProxyAwareFetch(options.getHttpProxy);
  const task = (async (): Promise<QuotaView | undefined> => {
    for (const auth of candidates) {
      const bases = baseUrls(env, auth);
      for (const base of bases) {
        const view =
          auth.kind === 'oauth'
            ? await queryBaseWithOAuth(fetchFn, base, auth, now(), options.onDebug)
            : await queryBaseWithCookie(fetchFn, base, auth, now(), options.onDebug);
        if (view) {
          setCacheEntry(key, view, now());
          return view;
        }
      }
    }
    return undefined;
  })().finally(() => {
    if (inFlight.get(key) === task) inFlight.delete(key);
  });

  inFlight.set(key, task);
  return task;
}
