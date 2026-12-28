/**
 * Antigravity（agy）订阅额度：
 * 仅通过官方 `agy -p /usage --output-format json` CLI 查询（严禁直连 `cloudcode-pa.googleapis.com`
 * 等内部 HTTP 接口），兼容系统 Keyring（macOS Keychain / Windows Credential Manager / Linux Secret
 * Service）、本地 OAuth 自动续期与企业/ADC 认证，并把 Gemini 池 / Claude+GPT 池 / 独立模型池的
 * 5 小时与每周窗口归一化成视图模型。
 */
import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { QuotaView, QuotaWindowView } from '@harness-deck/shared';
import { processEnvWithProxy } from '../backend/host.ts';
import { spawnSpec } from '../runtime/launch.ts';
import { parseEpochMs, rec, roundPercent, type QuotaServiceOptions, type Rec } from './util.ts';

const GROUP_MODELS_PREFIX = /^Models within this group:\s*/iu;
/** 与其它提供方一致：成功结果缓存 5 分钟。 */
export const ANTIGRAVITY_CACHE_MS = 300_000;
const CLI_TIMEOUT_MS = 30_000;
const CLI_MAX_BUFFER = 2 * 1024 * 1024;
const CLI_TRANSIENT_RETRY_DELAY_MS = 600;
const PERMANENT_CLI_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'EISDIR', 'ABORT_ERR']);

interface InFlightQuotaResult {
  readonly view?: QuotaView;
  readonly reasons: readonly string[];
}

/** 成功结果按 CLI 路径 + `.gemini` 目录缓存；并发同 key 请求共享同一在途 Promise。 */
const cache = new Map<string, { readonly at: number; readonly value: QuotaView }>();
const inFlight = new Map<string, Promise<InFlightQuotaResult>>();
const keyGenerations = new Map<string, number>();
let cacheGeneration = 0;

export function clearAntigravityQuotaCache(targetGeminiDir?: string): void {
  if (targetGeminiDir) {
    // 局部强刷仅清新鲜缓存，保留在途 inFlight：避免同 `.gemini` 目录并发起两个 agy 进程竞争 OAuth token 文件导致 cli-error-1。
    const suffix = `\0${targetGeminiDir}`;
    for (const key of [...cache.keys()]) {
      if (key.endsWith(suffix)) cache.delete(key);
    }
    return;
  }
  cacheGeneration += 1;
  cache.clear();
  inFlight.clear();
  keyGenerations.clear();
}

function geminiDir(env: Readonly<Record<string, string | undefined>>): string {
  return join(env.HOME ?? env.USERPROFILE ?? homedir(), '.gemini');
}

/**
 * 标准共享池的 bucketId → Webview 侧翻译键；
 * 独立模型池（如 `gemini-argon-wtu-weekly` / `Gemini 4 Argon`）保留服务端分组名，避免与主 Gemini 池冲突。
 */
function poolLabel(bucketId: string, groupName: string, bucketDisplayName: string): string {
  if (/^3p-(?:5h|weekly)$/iu.test(bucketId)) return '3p';
  if (/^gemini-(?:5h|weekly)$/iu.test(bucketId)) return 'gemini';
  return groupName.trim() || bucketDisplayName.trim() || bucketId;
}

function readGroupModels(group: Rec | undefined): readonly string[] | undefined {
  if (Array.isArray(group?.models)) {
    const models = group.models.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim());
    if (models.length > 0) return models;
  }
  if (typeof group?.description !== 'string') return undefined;
  const trimmed = group.description.trim();
  if (!GROUP_MODELS_PREFIX.test(trimmed)) return undefined;
  const models = trimmed
    .replace(GROUP_MODELS_PREFIX, '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return models.length > 0 ? models : undefined;
}

function readWindows(json: Rec): QuotaWindowView[] {
  const rawGroups = Array.isArray(json.groups) ? json.groups : [];
  const groups =
    rawGroups.length > 0
      ? rawGroups
      : Array.isArray(json.buckets) && json.buckets.length > 0
        ? [{ buckets: json.buckets }]
        : [];
  const seen = new Set<string>();
  const windows: QuotaWindowView[] = [];
  for (const rawGroup of groups) {
    const group = rec(rawGroup);
    const groupName =
      (typeof group?.displayName === 'string' && group.displayName) ||
      (typeof group?.name === 'string' && group.name) ||
      '';
    const models = readGroupModels(group);
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    for (const rawBucket of buckets) {
      const bucket = rec(rawBucket);
      // 被限流时不生效的窗口（例如 weekly 打满后 5 小时窗口 disabled）不展示。
      if (bucket?.disabled === true) continue;
      const bucketId =
        (typeof bucket?.bucketId === 'string' && bucket.bucketId) ||
        (typeof bucket?.id === 'string' && bucket.id) ||
        '';
      const bucketDisplayName =
        (typeof bucket?.displayName === 'string' && bucket.displayName) ||
        (typeof bucket?.name === 'string' && bucket.name) ||
        '';
      const rawWindow =
        (typeof bucket?.window === 'string' && bucket.window) ||
        (typeof bucket?.refreshWindowLabel === 'string' && bucket.refreshWindowLabel) ||
        (typeof bucket?.refresh_window_label === 'string' && bucket.refresh_window_label) ||
        '';
      const rawResetTime = bucket?.resetTime ?? bucket?.reset_time;
      const rawFraction = bucket?.remainingFraction ?? bucket?.remaining_fraction;
      let fraction: number | undefined;
      if (typeof rawFraction === 'number' && Number.isFinite(rawFraction)) {
        fraction = rawFraction;
      } else if (rawFraction === undefined && bucketId && (rawWindow || rawResetTime !== undefined)) {
        // Go proto3 / encoding/json `omitempty` 在剩余额度恰好为 0 时会省略 remainingFraction / remaining_fraction
        fraction = 0;
      }
      if (fraction === undefined) continue;
      const remaining = Math.min(1, Math.max(0, fraction));
      const label = poolLabel(bucketId, groupName, bucketDisplayName);
      const kind = /week|7d/iu.test(rawWindow) || /weekly/iu.test(bucketId) ? 'weekly' : 'session';
      const key = `${kind}:${label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const remainingPercent = roundPercent(remaining * 100);
      const usedPercent = roundPercent(100 - remainingPercent);
      // 未消耗额度（remainingFraction === 1）时服务端返回的是 `now + window` 的滑动占位时间，不展示倒计时。
      const resetsAt = remaining < 1 ? parseEpochMs(rawResetTime) : undefined;
      windows.push({
        kind,
        label,
        ...(models ? { models } : {}),
        usedPercent,
        remainingPercent,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      });
    }
  }
  return windows;
}

/** 解析 `agy -p /usage --output-format json` 的标准输出为统一 `QuotaView`。 */
export function parseAntigravityUsageCliOutput(stdout: string, now = Date.now()): QuotaView | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  let root: Rec | undefined;
  try {
    root = rec(JSON.parse(trimmed));
  } catch {
    // 兼容前置/尾随日志行：从最后一行向前寻找合法 JSON 对象
    const lines = trimmed.split(/\r?\n/u);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim();
      if (!line || !line.startsWith('{') || !line.endsWith('}')) continue;
      try {
        const candidate = rec(JSON.parse(line));
        if (candidate && (candidate.command !== undefined || candidate.groups !== undefined || candidate.data !== undefined)) {
          root = candidate;
          break;
        }
      } catch {
        // ignore non-JSON line
      }
    }
    // 兼容前置警告日志 + 多行 pretty-printed JSON 的混合输出
    if (!root) {
      const firstBrace = trimmed.indexOf('{');
      const lastBrace = trimmed.lastIndexOf('}');
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        try {
          const candidate = rec(JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)));
          if (candidate && (candidate.command !== undefined || candidate.groups !== undefined || candidate.data !== undefined)) {
            root = candidate;
          }
        } catch {
          // ignore unparseable block
        }
      }
    }
  }
  if (!root) return undefined;
  if (typeof root.status === 'string' && root.status.toUpperCase() === 'ERROR') {
    return undefined;
  }
  const command = rec(root.command);
  const data = rec(command?.data) ?? rec(root.data) ?? root;
  const windows = readWindows(data);
  if (windows.length === 0) return undefined;
  return { windows, queriedAt: now };
}

async function hasAntigravityStateOnDisk(
  env: Readonly<Record<string, string | undefined>>,
  rawTokenJson?: string,
): Promise<boolean> {
  if (rawTokenJson?.trim()) return true;
  if (env.AGY_ADC_AUTH?.trim()) return true;
  try {
    await access(geminiDir(env));
    return true;
  } catch {
    return false;
  }
}

function sanitizeCliStderr(stderr: string | Buffer | undefined): string | undefined {
  if (!stderr) return undefined;
  const text = (typeof stderr === 'string' ? stderr : stderr.toString('utf8')).trim();
  if (!text) return undefined;
  const firstLine = text.split(/\r?\n/u).find((line) => line.trim().length > 0)?.trim();
  if (!firstLine) return undefined;
  const redacted = firstLine
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/giu, 'Bearer ***')
    .replace(/\bya29\.[A-Za-z0-9._-]+\b/gu, 'ya29.***');
  return redacted.length > 160 ? `${redacted.slice(0, 160)}…` : redacted;
}

function defaultRunAgyUsageCli(options: {
  readonly command: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
}): Promise<string | undefined> {
  const env: NodeJS.ProcessEnv = { ...options.env, NO_COLOR: '1' };
  const spec = spawnSpec(
    options.command,
    // 显式使用 `--no-server`，防止多账号并发查额度时误连共享 CLI server 导致跨账号串号或偶发失败
    ['--no-server', '-p', '/usage', '--output-format', 'json'],
    process.platform,
    env,
  );
  return new Promise<string | undefined>((resolve, reject) => {
    execFile(
      spec.file,
      spec.args,
      {
        cwd: tmpdir(),
        env,
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: CLI_MAX_BUFFER,
        windowsHide: true,
        ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = sanitizeCliStderr(stderr);
          if (detail) {
            (error as Error & { stderrSummary?: string }).stderrSummary = detail;
          }
          reject(error);
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout));
      },
    );
  });
}

function isPermanentCliError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  if (PERMANENT_CLI_ERROR_CODES.has(code)) return true;
  if ('name' in err && (err as { name?: unknown }).name === 'AbortError') return true;
  return false;
}

function formatCliErrorReason(err: unknown): string {
  const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  const stderrSummary =
    err && typeof err === 'object' && 'stderrSummary' in err && typeof (err as { stderrSummary?: unknown }).stderrSummary === 'string'
      ? (err as { stderrSummary: string }).stderrSummary
      : undefined;
  const base = code ? `cli-error-${code}` : 'cli-failed';
  return stderrSummary ? `${base} (${stderrSummary})` : base;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function queryViaCli(params: {
  readonly cliCommand: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => number;
  readonly force?: boolean;
  readonly getHttpProxy?: () => string | undefined;
  readonly runCliUsage?: QuotaServiceOptions['runCliUsage'];
  readonly onDebug?: (detail: string) => void;
}): Promise<QuotaView | undefined> {
  const { cliCommand, env, now, force, getHttpProxy, runCliUsage, onDebug } = params;
  const cliCacheKey = `cli:${cliCommand}\0${geminiDir(env)}`;
  const cached = force ? undefined : cache.get(cliCacheKey);
  if (cached && now() - cached.at < ANTIGRAVITY_CACHE_MS) return cached.value;

  let pending = force ? undefined : inFlight.get(cliCacheKey);
  if (!pending) {
    const generation = cacheGeneration;
    const localGen = (keyGenerations.get(cliCacheKey) ?? 0) + (force ? 1 : 0);
    if (force) {
      keyGenerations.set(cliCacheKey, localGen);
    }
    const runner = runCliUsage ?? defaultRunAgyUsageCli;
    const effectiveEnv = processEnvWithProxy(env, getHttpProxy?.());
    const retryDelayMs = runCliUsage ? 0 : CLI_TRANSIENT_RETRY_DELAY_MS;
    let created: Promise<InFlightQuotaResult>;
    const attemptOnce = async (): Promise<{ readonly view?: QuotaView; readonly reason?: string; readonly retryable?: boolean }> => {
      try {
        const stdout = await runner({ command: cliCommand, env: effectiveEnv });
        if (!stdout?.trim()) {
          return { reason: 'cli-empty-output', retryable: true };
        }
        const view = parseAntigravityUsageCliOutput(stdout, now());
        if (!view) {
          return { reason: 'cli-empty-windows', retryable: true };
        }
        return { view };
      } catch (err) {
        return { reason: formatCliErrorReason(err), retryable: !isPermanentCliError(err) };
      }
    };
    const isCurrent = () => generation === cacheGeneration && (keyGenerations.get(cliCacheKey) ?? 0) === localGen;
    const run = async (): Promise<InFlightQuotaResult> => {
      const reasons: string[] = [];
      let outcome = await attemptOnce();
      if (!outcome.view && outcome.retryable && isCurrent()) {
        if (retryDelayMs > 0) await sleep(retryDelayMs);
        if (isCurrent()) {
          outcome = await attemptOnce();
        }
      }
      if (outcome.view) {
        if (isCurrent()) {
          cache.set(cliCacheKey, { at: now(), value: outcome.view });
        }
        return { view: outcome.view, reasons };
      }
      if (outcome.reason) reasons.push(outcome.reason);
      return { reasons };
    };
    created = run().finally(() => {
      if (inFlight.get(cliCacheKey) === created) {
        inFlight.delete(cliCacheKey);
      }
    });
    inFlight.set(cliCacheKey, created);
    pending = created;
  }

  const result = await pending;
  if (!result.view && onDebug) {
    for (const reason of result.reasons) onDebug(reason);
  }
  return result.view;
}

/** 查询 Antigravity 订阅额度；仅通过官方 `agy -p /usage --output-format json` CLI 获取。 */
export async function queryAntigravityQuota(
  options: QuotaServiceOptions & { readonly force?: boolean } = {},
): Promise<QuotaView | undefined> {
  const now = options.now ?? Date.now;
  const env = options.env ?? process.env;
  const cliCommand = options.cliCommand?.trim();

  if (!cliCommand) {
    options.onDebug?.('cli-unavailable');
    return undefined;
  }

  if (!(await hasAntigravityStateOnDisk(env, options.rawTokenJson))) {
    options.onDebug?.('disk-token-missing');
    return undefined;
  }

  return await queryViaCli({
    cliCommand,
    env,
    now,
    ...(options.force ? { force: true } : {}),
    ...(options.getHttpProxy ? { getHttpProxy: options.getHttpProxy } : {}),
    ...(options.runCliUsage ? { runCliUsage: options.runCliUsage } : {}),
    ...(options.onDebug ? { onDebug: options.onDebug } : {}),
  });
}
