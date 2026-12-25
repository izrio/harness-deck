/**
 * CodeBuddy / WorkBuddy 每日签到服务（参考 Magpie `opencode-workbuddy-auth` 实现）。
 *
 * 协议流程：
 * 1. `POST /v2/billing/meter/checkin-activity-status` 检查当日活动是否开启与是否已签到；
 * 2. 若活动有效且未签到，调用 `POST /v2/billing/meter/daily-checkin` 领取当日积分（瞬态 5xx / 10000 最多重试 2 次）；
 * 3. 若签到返回 401，探测 `/billing/meter/get-user-resource-summary` 区分「凭据过期」与「仅支持官方桌面端签到」；
 * 4. 若命中安全风控（`blocked for security`），冷却至次日北京时间 00:00（手动立即签到可覆盖）。
 *
 * 所有外部请求统一通过 `createProxyAwareFetch` 发起，兼容 VS Code 本地 / WSL2 / SSH / Sidecar / 桌面端。
 */
import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AccountCheckinOutcome, AccountCheckinStatus, AccountConfig, AccountRegion } from '@harness-deck/shared';
import type { SecretStore } from '../host/HostPlatform.ts';
import { createProxyAwareFetch, describeFetchError, type FetchLike } from '../providers/proxyFetch.ts';
import { extractCodebuddyAuthInfo, type CodebuddyAuthInfo } from '../quota/codebuddy.ts';
import { rec } from '../quota/util.ts';
import { readCodebuddyDiskAuthSnapshot } from './AccountIsolation.ts';
import {
  accountApiKeySecretKey,
  accountSlotSecretKey,
  isSystemAccountId,
} from './AccountStore.ts';

export const CODEBUDDY_CHECKIN_STORAGE_KEY = 'harnessDeck.accountCheckins';

const BEIJING_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 24 * 3_600_000;
const TIMEOUT_MS = 20_000;

/** 服务端返回业务失败后的自动重试冷却（30 分钟，与 Magpie 一致）。 */
export const CHECKIN_RETRY_FAILED_MS = 30 * 60_000;
/** 断网/超时等无响应错误的自动重试退避（1 分钟，与 Magpie 一致）。 */
export const CHECKIN_RETRY_NETWORK_MS = 60_000;

const CHINA_PRIMARY_BASE = 'https://copilot.tencent.com';
const CHINA_FALLBACK_BASE = 'https://www.codebuddy.cn';
const OVERSEA_PRIMARY_BASE = 'https://www.workbuddy.ai';
const OVERSEA_FALLBACK_BASE = 'https://www.codebuddy.ai';

const CHECKIN_STATUS_PATH = '/v2/billing/meter/checkin-activity-status';
const CHECKIN_CLAIM_PATH = '/v2/billing/meter/daily-checkin';
const RESOURCE_SUMMARY_PATH = '/billing/meter/get-user-resource-summary';

const CLOUD_HOSTED_PATTERNS = [
  /^[a-z0-9-]+\.sso\.copilot\.tencent\.com$/u,
  /^[a-z0-9-]+\.copilot\.qq\.com$/u,
  /^[a-z0-9-]+\.sso\.codebuddy\.cn$/u,
];
const IOA_HOSTS = new Set(['tencent.sso.copilot.tencent.com', 'tencent.sso.codebuddy.cn']);

const CHECKIN_BLOCKED_RE = /blocked for security/iu;

const CN_CLIENT = {
  app: '5.13.2',
  appName: 'WorkBuddy',
  electronName: 'WorkBuddy',
  chrome: '138.0.7204.251',
  electron: '37.10.3',
} as const;

const AI_CLIENT = {
  app: '5.12.5',
  appName: 'workbuddy-ai',
  electronName: 'WorkBuddyAI',
  chrome: '138.0.7204.251',
  electron: '37.10.3',
} as const;

/** 返回指定时间戳对应的北京时间自然日字符串（`YYYY-MM-DD`）。 */
export function beijingDayString(nowMs: number = Date.now()): string {
  return new Date(nowMs + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

/** 返回下一个北京时间 00:00 的 epoch ms。 */
export function nextBeijingMidnightMs(nowMs: number = Date.now()): number {
  return (Math.floor((nowMs + BEIJING_OFFSET_MS) / DAY_MS) + 1) * DAY_MS - BEIJING_OFFSET_MS;
}

const VALID_OUTCOMES = new Set<AccountCheckinOutcome>(['claimed', 'done', 'inactive', 'ineligible', 'failed']);

/** 从 `globalState` 解析持久化的账号签到记录，丢弃损坏或非法条目。 */
export function parseAccountCheckinRecords(raw: unknown): Record<string, AccountCheckinStatus> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, AccountCheckinStatus> = {};
  for (const [accountId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!accountId.trim() || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const obj = value as Record<string, unknown>;
    const day = typeof obj.day === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(obj.day) ? obj.day : undefined;
    const at = typeof obj.at === 'number' && Number.isFinite(obj.at) ? obj.at : undefined;
    const outcome =
      typeof obj.outcome === 'string' && VALID_OUTCOMES.has(obj.outcome as AccountCheckinOutcome)
        ? (obj.outcome as AccountCheckinOutcome)
        : undefined;
    if (!day || at === undefined || !outcome) continue;
    const credit =
      typeof obj.credit === 'number' && Number.isFinite(obj.credit) && obj.credit > 0 ? obj.credit : undefined;
    const streak =
      typeof obj.streak === 'number' && Number.isFinite(obj.streak) && obj.streak > 0
        ? Math.round(obj.streak)
        : undefined;
    const message = typeof obj.message === 'string' && obj.message.trim() ? obj.message.trim() : undefined;
    const retryAfter =
      typeof obj.retryAfter === 'number' && Number.isFinite(obj.retryAfter) && obj.retryAfter > 0
        ? obj.retryAfter
        : undefined;
    out[accountId] = {
      day,
      at,
      outcome,
      ...(credit !== undefined ? { credit } : {}),
      ...(streak !== undefined ? { streak } : {}),
      ...(message ? { message } : {}),
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    };
  }
  return out;
}

/** 判断某账号在自动签到调度下此刻是否需要执行签到。 */
export function shouldAutoCheckinAccount(
  record: AccountCheckinStatus | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!record) return true;
  if (record.day !== beijingDayString(nowMs)) return true;
  if (
    record.outcome === 'claimed' ||
    record.outcome === 'done' ||
    record.outcome === 'inactive' ||
    record.outcome === 'ineligible'
  ) {
    return false;
  }
  if (record.retryAfter !== undefined && nowMs < record.retryAfter) {
    return false;
  }
  return true;
}

/** 构造与 WorkBuddy / CodeBuddy 桌面端一致的 Electron 签到 User-Agent。 */
export function buildCodebuddyCheckinUserAgent(
  isOversea: boolean,
  platform: NodeJS.Platform = process.platform,
): string {
  const client = isOversea ? AI_CLIENT : CN_CLIENT;
  const osPart = platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'Windows NT 10.0; Win64; x64';
  const names =
    client.electronName.toLowerCase() === client.appName.toLowerCase()
      ? `${client.electronName}/${client.app}`
      : `${client.electronName}/${client.app} ${client.appName}/${client.app}`;
  return `Mozilla/5.0 (${osPart}) AppleWebKit/537.36 (KHTML, like Gecko) ${names} Chrome/${client.chrome} Electron/${client.electron} Safari/537.36`;
}

function normalizeHost(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(/^https?:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return url.hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** 根据账号区域、会话 domain 与环境变量解析签到候选网关与国内外标识。 */
export function resolveCodebuddyCheckinEndpoints(
  auth: Pick<CodebuddyAuthInfo, 'domain'>,
  region?: AccountRegion,
  env?: Readonly<Record<string, string | undefined>>,
): { readonly endpoints: readonly string[]; readonly isOversea: boolean } {
  const explicit = env?.CODEBUDDY_BASE_URL?.trim();
  const host = normalizeHost(auth.domain);
  const internetEnv = (env?.CODEBUDDY_INTERNET_ENVIRONMENT ?? '').trim().toLowerCase();

  const isOversea =
    region === 'ai' ||
    internetEnv === 'external' ||
    Boolean(
      host &&
        (host === 'www.codebuddy.ai' ||
          host.endsWith('.codebuddy.ai') ||
          host === 'www.workbuddy.ai' ||
          host.endsWith('.workbuddy.ai')),
    );

  if (explicit) {
    return { endpoints: [explicit.replace(/\/+$/u, '')], isOversea };
  }

  if (host && !IOA_HOSTS.has(host) && CLOUD_HOSTED_PATTERNS.some((re) => re.test(host))) {
    return { endpoints: [`https://${host}`], isOversea: false };
  }

  if (isOversea) {
    return {
      endpoints: [OVERSEA_PRIMARY_BASE, OVERSEA_FALLBACK_BASE],
      isOversea: true,
    };
  }

  return {
    endpoints: [CHINA_PRIMARY_BASE, CHINA_FALLBACK_BASE],
    isOversea: false,
  };
}

function sanitizeUpstreamMessage(raw: string, accessToken?: string): string {
  let text = raw.trim();
  if (!text) return '';
  if (/^\s*</u.test(text)) {
    text = text
      .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/giu, ' ')
      .replace(/<[^>]*>/gu, ' ');
  }
  text = text.replace(/\s+/gu, ' ').trim();
  if (accessToken && accessToken.length >= 8) {
    text = text.split(accessToken).join('…');
  }
  text = text
    .replace(/\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]*/gu, '…')
    .replace(/\b(bearer)\s+[^\s"',;]+/giu, '$1 …');
  if (text.length > 200) {
    text = `${text.slice(0, 200).trimEnd()}…`;
  }
  return text;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function positiveFiniteNumber(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

interface MeterError extends Error {
  readonly status?: number;
  readonly code?: number;
  readonly unreadable?: boolean;
  readonly networkError?: boolean;
}

function createMeterError(
  message: string,
  meta: { readonly status?: number; readonly code?: number; readonly unreadable?: boolean; readonly networkError?: boolean },
): MeterError {
  return Object.assign(new Error(message), meta);
}

function buildCheckinHeaders(
  auth: CodebuddyAuthInfo,
  endpoint: string,
  isOversea: boolean,
  path: string,
  platform: NodeJS.Platform,
): Record<string, string> {
  const endpointHost = new URL(endpoint).host;
  const domain = normalizeHost(auth.domain) ?? endpointHost;
  const isCheckinCall = path === CHECKIN_STATUS_PATH || path === CHECKIN_CLAIM_PATH;
  const client = isOversea ? AI_CLIENT : CN_CLIENT;
  const userAgent = isCheckinCall
    ? buildCodebuddyCheckinUserAgent(isOversea, platform)
    : `WorkBuddy/${client.app}`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': userAgent,
    Authorization: `Bearer ${auth.accessToken}`,
    'X-User-Id': auth.uid ?? '',
    'X-Domain': domain,
    'X-Product': 'SaaS',
    'X-IDE-Type': 'WorkBuddy',
  };
  if (auth.enterpriseId) {
    headers['X-Enterprise-Id'] = auth.enterpriseId;
    headers['X-Tenant-Id'] = auth.enterpriseId;
  }
  if (auth.authMethod) headers['X-Auth-Method'] = auth.authMethod;
  if (auth.idSource) headers['X-Id-Source'] = auth.idSource;
  return headers;
}

async function postMeter(
  fetchFn: FetchLike,
  endpoint: string,
  path: string,
  auth: CodebuddyAuthInfo,
  isOversea: boolean,
  platform: NodeJS.Platform,
  body: Record<string, unknown> = {},
): Promise<Record<string, unknown> | undefined> {
  let res: Response;
  try {
    res = await fetchFn(`${endpoint}${path}`, {
      method: 'POST',
      headers: buildCheckinHeaders(auth, endpoint, isOversea, path, platform),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw createMeterError(describeFetchError(err), { networkError: true });
  }

  let raw = '';
  try {
    raw = await res.text();
  } catch (err) {
    throw createMeterError(describeFetchError(err), { networkError: true });
  }

  let parsed = true;
  let envObj: Record<string, unknown> = {};
  try {
    const json: unknown = raw.trim() ? JSON.parse(raw) : {};
    envObj = rec(json) ?? {};
  } catch {
    parsed = false;
  }

  if (res.ok && !parsed) {
    const snippet = sanitizeUpstreamMessage(raw.slice(0, 120), auth.accessToken) || '(empty)';
    throw createMeterError(`unreadable reply ${snippet}`, {
      status: res.status,
      code: 0,
      unreadable: true,
    });
  }

  const rawCode = envObj.code;
  const code = typeof rawCode === 'number' ? rawCode : Number.parseInt(String(rawCode ?? ''), 10) || 0;
  const msg = nonEmptyString(envObj.msg);

  if (!res.ok) {
    const nestedError = rec(envObj.error);
    const extra =
      nonEmptyString(envObj.message) ??
      nonEmptyString(nestedError?.message) ??
      (parsed ? '' : raw.slice(0, 16_384));
    const safeExtra = extra ? sanitizeUpstreamMessage(extra, auth.accessToken) : '';
    const safeMsg = msg ? sanitizeUpstreamMessage(msg, auth.accessToken) : '';
    if (code) {
      throw createMeterError(safeMsg || (safeExtra ? `error ${code}: ${safeExtra}` : `error ${code}`), {
        status: res.status,
        code,
      });
    }
    if (safeMsg) throw createMeterError(safeMsg, { status: res.status, code });
    throw createMeterError(safeExtra || `HTTP ${res.status}`, { status: res.status, code });
  }

  if (code) {
    const safeMsg = msg ? sanitizeUpstreamMessage(msg, auth.accessToken) : '';
    throw createMeterError(safeMsg || `error ${code}`, { status: res.status, code });
  }

  return rec(envObj.data);
}

function refusedStatus(
  err: MeterError,
  nowMs: number,
  day: string,
): CodebuddyCheckinResult {
  const message = err.message || 'Check-in failed';
  if (CHECKIN_BLOCKED_RE.test(message)) {
    return {
      status: {
        day,
        at: nowMs,
        outcome: 'failed',
        message,
        retryAfter: nextBeijingMidnightMs(nowMs),
      },
    };
  }
  const isNetwork = err.networkError === true || typeof err.status !== 'number';
  return {
    status: {
      day,
      at: nowMs,
      outcome: 'failed',
      message,
      retryAfter: nowMs + (isNetwork ? CHECKIN_RETRY_NETWORK_MS : CHECKIN_RETRY_FAILED_MS),
    },
    ...(isNetwork ? { networkError: true } : {}),
  };
}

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

export interface CodebuddyCheckinOptions {
  readonly accountId: string;
  readonly account?: AccountConfig;
  readonly isActiveSlot?: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly secrets: SecretStore;
  readonly getHttpProxy?: () => string | undefined;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
  /** 瞬态错误重试间隔（毫秒）；测试时可传 `[0, 0]`。 */
  readonly retryDelaysMs?: readonly number[];
  /** 可选直接注入 OAuth 快照（测试或调用方已有快照时使用）。 */
  readonly rawTokenJson?: string;
}

export interface CodebuddyCheckinResult {
  readonly status: AccountCheckinStatus;
  readonly networkError?: boolean;
}

/**
 * 执行指定 CodeBuddy 官方账号的每日签到。
 * 绝不抛出未捕获异常；所有结果均封装为结构化 `AccountCheckinStatus`。
 */
export async function performCodebuddyCheckin(
  options: CodebuddyCheckinOptions,
): Promise<CodebuddyCheckinResult> {
  const nowFn = options.now ?? Date.now;
  const nowMs = nowFn();
  const day = beijingDayString(nowMs);
  const platform = options.platform ?? process.platform;
  const retryDelays = options.retryDelaysMs ?? [2_000, 4_000];

  // 1. 解析凭据（与 AccountInspector.inspectCodebuddy 保持完全一致的隔离边界，严禁非激活槽位误读磁盘串号）
  let slotRaw = options.rawTokenJson?.trim() || undefined;
  if (!slotRaw) {
    const slotKey = accountSlotSecretKey(options.accountId);
    const storedSlot = (await options.secrets.get(slotKey))?.trim();
    slotRaw = storedSlot;

    const canReadDisk = isSystemAccountId(options.accountId)
      ? options.isActiveSlot !== false
      : options.isActiveSlot === true && Boolean(storedSlot);
    if (canReadDisk) {
      const diskRaw =
        (await readCodebuddyDiskAuthSnapshot(options.env, platform))?.trim() ??
        (await readLinuxConfigAuthSnapshot(options.env))?.trim();
      if (diskRaw) {
        slotRaw = diskRaw;
      }
    }
  }

  if (!slotRaw && !isSystemAccountId(options.accountId)) {
    const savedApiKey = (await options.secrets.get(accountApiKeySecretKey(options.accountId)))?.trim();
    if (savedApiKey) {
      return {
        status: {
          day,
          at: nowMs,
          outcome: 'ineligible',
          message: 'API Key accounts cannot claim daily check-in; sign in with an official account.',
        },
      };
    }
  }

  const authInfo = slotRaw ? extractCodebuddyAuthInfo(slotRaw) : undefined;
  if (!authInfo?.accessToken) {
    if (authInfo?.tokenEncrypted) {
      return {
        status: {
          day,
          at: nowMs,
          outcome: 'ineligible',
          message: 'Encrypted desktop sign-in cannot be used for check-in; please sign in via CLI OAuth.',
        },
      };
    }
    return {
      status: {
        day,
        at: nowMs,
        outcome: 'failed',
        message: 'Not signed in',
        retryAfter: nowMs + CHECKIN_RETRY_FAILED_MS,
      },
    };
  }

  const { endpoints, isOversea } = resolveCodebuddyCheckinEndpoints(
    authInfo,
    options.account?.region,
    options.env,
  );
  const fetchFn = options.fetchImpl ?? createProxyAwareFetch(options.getHttpProxy);

  // 2. 先查询活动状态（只读请求，支持在主/备网关间探测可用入口，绝不重复触发写接口）
  let activeEndpoint: string | undefined;
  let activityData: Record<string, unknown> | undefined;
  let lastStatusErr: MeterError | undefined;

  for (let idx = 0; idx < endpoints.length; idx++) {
    const endpoint = endpoints[idx]!;
    try {
      activityData = await postMeter(fetchFn, endpoint, CHECKIN_STATUS_PATH, authInfo, isOversea, platform);
      activeEndpoint = endpoint;
      break;
    } catch (rawErr) {
      const err = rawErr as MeterError;
      if (err.code === 1001) {
        return { status: { day, at: nowFn(), outcome: 'done' } };
      }
      lastStatusErr = err;
      // 仅在网络异常、404 或非风控 5xx 时尝试备用网关；明确的 401/业务拒绝直接收口
      const canFallback =
        idx + 1 < endpoints.length &&
        (err.networkError === true ||
          err.status === 404 ||
          (typeof err.status === 'number' && err.status >= 500 && !CHECKIN_BLOCKED_RE.test(err.message)));
      if (!canFallback) {
        return refusedStatus(err, nowFn(), day);
      }
    }
  }

  if (!activeEndpoint) {
    return refusedStatus(lastStatusErr ?? createMeterError('Check-in status unavailable', {}), nowFn(), day);
  }

  if (!activityData?.active) {
    return { status: { day, at: nowFn(), outcome: 'inactive' } };
  }

  const alreadyCheckedIn = Boolean(activityData.today_checked_in ?? activityData.todayCheckedIn);
  if (alreadyCheckedIn) {
    const credit = positiveFiniteNumber(activityData.today_credit ?? activityData.daily_credit);
    const streak = positiveFiniteNumber(activityData.streak_days ?? activityData.streakDays);
    return {
      status: {
        day,
        at: nowFn(),
        outcome: 'done',
        ...(credit !== undefined ? { credit } : {}),
        ...(streak !== undefined ? { streak: Math.round(streak) } : {}),
      },
    };
  }

  // 3. 发起每日签到领取（瞬态 5xx / 10000 最多重试 retryDelays.length 次）
  for (let attempt = 0; ; attempt++) {
    try {
      const claimed = await postMeter(fetchFn, activeEndpoint, CHECKIN_CLAIM_PATH, authInfo, isOversea, platform);
      const credit = positiveFiniteNumber(claimed?.credit ?? claimed?.today_credit ?? claimed?.daily_credit);
      const streak = positiveFiniteNumber(claimed?.streak_days ?? claimed?.streakDays);
      const rawMsg = nonEmptyString(claimed?.message);
      const message = rawMsg ? sanitizeUpstreamMessage(rawMsg, authInfo.accessToken) : undefined;
      return {
        status: {
          day,
          at: nowFn(),
          outcome: 'claimed',
          ...(credit !== undefined ? { credit } : {}),
          ...(streak !== undefined ? { streak: Math.round(streak) } : {}),
          ...(message ? { message } : {}),
        },
      };
    } catch (rawErr) {
      const err = rawErr as MeterError;
      if (err.code === 1001) {
        return { status: { day, at: nowFn(), outcome: 'done' } };
      }
      if (err.code === 1002) {
        return { status: { day, at: nowFn(), outcome: 'ineligible', message: err.message } };
      }
      if (err.code === 1003) {
        return { status: { day, at: nowFn(), outcome: 'inactive', message: err.message } };
      }
      if (err.status === 401) {
        // 探测积分汇总接口：若凭据本身仍有效，说明该账号签到需要官方桌面端环境
        try {
          await postMeter(fetchFn, activeEndpoint, RESOURCE_SUMMARY_PATH, authInfo, isOversea, platform);
          return {
            status: {
              day,
              at: nowFn(),
              outcome: 'ineligible',
              message: 'Check-in requires the official CodeBuddy / WorkBuddy desktop app.',
            },
          };
        } catch {
          return refusedStatus(err, nowFn(), day);
        }
      }
      if (err.unreadable) {
        return {
          status: {
            day,
            at: nowFn(),
            outcome: 'failed',
            message: `check-in: ${err.message}`,
            retryAfter: nowFn() + CHECKIN_RETRY_FAILED_MS,
          },
        };
      }
      const transient =
        ((typeof err.status === 'number' && err.status >= 500) || err.code === 10000) &&
        !CHECKIN_BLOCKED_RE.test(err.message);
      if (transient && attempt < retryDelays.length) {
        const delay = retryDelays[attempt] ?? 0;
        if (delay > 0) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, delay);
            timer.unref?.();
          });
        }
        continue;
      }
      return refusedStatus(err, nowFn(), day);
    }
  }
}
