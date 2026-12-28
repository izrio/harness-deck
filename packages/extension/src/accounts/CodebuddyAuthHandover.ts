/**
 * CodeBuddy 并发 OAuth 凭据交接与单飞续期协调器。
 *
 * 根因与机制：
 * - CodeBuddy CLI 默认通过 `FileAuthenticationStorage` 共享用户级目录
 *   `CodeBuddyExtension/Data/Public/auth/*.info`（不受 `CODEBUDDY_CONFIG_DIR` 隔离），
 *   并在每次进程启动时无跨进程锁地触发 `scheduleRefreshSession(true)`（`POST /v2/.../auth/token/refresh`），
 *   且任意 401 响应都会经由 `FetchInterceptor` 触发 `logout()` 写 `.logged-out` 并重命名 `.info`。
 * - 并发启动多个 `codebuddy -p` 进程时，多个进程同时携带同一 `refreshToken` 请求轮换，会触发 OAuth
 *   服务端 refresh token 重用检测并吊销整条登录会话（所有并行进程与后续单路会话持续 401）。
 *
 * 防护策略（三层纵深）：
 * 1. **只读内存快照交接（优先，支持全并发）**：
 *    当本机 CodeBuddy CLI 支持 `CODEBUDDY_CREDENTIALS_IN_MEMORY=1` + `CODEBUDDY_AUTH_SNAPSHOT_PATH`
 *    且目标账号 OAuth 快照含明文有效 `accessToken` 时，剥离 `refreshToken` 并写入当前时间戳
 *    `lastRefreshTime: Date.now()` 到受控 `0600` 临时快照文件；子进程仅在内存中持有 `accessToken`，
 *    永不触发 refresh token 轮换、永不触碰磁盘 `.info`、永不写 `.logged-out` 或调用 `/auth/logout`。
 * 2. **单飞续期（仅在 accessToken 临期/过期或遭遇 401 时触发）**：
 *    通过进程内单飞 Promise + 跨进程互斥锁文件（`wx` 原子创建 + 死进程/超时锁回收）+ 二次检查，
 *    确保同一账号至多只有一个短生命周期 leader 进程执行刷新，完成后同步回 SecretStorage 再放行并发子进程。
 * 3. **降级串行租约（兜底，兼容旧版 CLI 与 macOS/Windows 加密凭据）**：
 *    当 CLI 不支持内存交接或 `.info` 中的 token 被系统钥匙串加密无法提取明文时，
 *    按 `authDir` 获取 FIFO 互斥租约（支持 `AbortSignal`），对共享磁盘 OAuth 槽位的后台/探测进程严格串行化，
 *    从根源杜绝并发轮换竞争。
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { AccountConfig } from '@harness-deck/shared';
import { CodebuddyConnection } from '../codebuddy/connection.ts';
import type { SecretStore } from '../host/HostPlatform.ts';
import { rec } from '../quota/util.ts';
import {
  codebuddyAuthDir,
  codebuddySnapshotsSameAccount,
  isNotOlderCodebuddySnapshot,
  parseCodebuddySnapshotMeta,
  readCodebuddyDiskAuthSnapshot,
  switchCodebuddyCredentialSlot,
} from './AccountIsolation.ts';
import { accountSlotSecretKey, isSystemAccountId } from './AccountStore.ts';

/** 默认提前续期窗口：15 分钟；若本次运行显式指定 timeoutMs，则覆盖整个运行超时 + 5 分钟余量（上限 2 小时）。 */
export const DEFAULT_EXPIRY_REFRESH_MARGIN_MS = 15 * 60_000;
const MAX_TIMEOUT_MARGIN_MS = 2 * 60 * 60_000;
const EXTRA_RUN_BUFFER_MS = 5 * 60_000;
const STALE_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60_000;
const SWEEP_INTERVAL_MS = 60 * 60_000;
const CROSS_PROCESS_LOCK_STALE_MS = 30_000;
const CROSS_PROCESS_LOCK_MAX_WAIT_MS = 20_000;
const CROSS_PROCESS_LOCK_POLL_MS = 150;
const FAILED_REFRESH_COOLDOWN_MS = 60_000;
const REJECTED_TOKEN_TTL_MS = 10 * 60_000;
const LEADER_REFRESH_TIMEOUT_MS = 12_000;
const LEADER_POLL_INTERVAL_MS = 250;
const MAX_CAPABILITY_CACHE_ENTRIES = 32;

const capabilityCache = new Map<string, boolean>();
const lastSweepAtByDir = new Map<string, number>();
const inFlightRefreshes = new Map<string, Promise<string | undefined>>();
const recentFailedRefreshes = new Map<string, number>();
const rejectedTokensByAccount = new Map<string, { readonly token: string; readonly at: number }>();

interface LeaseQueueEntry {
  readonly grant: () => void;
  readonly cancel: () => void;
}

interface LeaseState {
  active: boolean;
  readonly queue: LeaseQueueEntry[];
}

const diskOAuthLeases = new Map<string, LeaseState>();

export type CodebuddyHandoverSessionResult =
  | {
      readonly kind: 'ready';
      readonly payloadJson: string;
      readonly accessToken: string;
      readonly expiresAt?: number;
      readonly domain?: string;
      readonly hasRefreshToken: boolean;
    }
  | {
      readonly kind: 'needs-refresh';
      readonly accessToken?: string;
      readonly expiresAt?: number;
      readonly refreshExpiresAt?: number;
      readonly domain?: string;
    }
  | { readonly kind: 'encrypted' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'missing' };

export function computeCodebuddyMinValidMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_EXPIRY_REFRESH_MARGIN_MS;
  }
  return Math.max(DEFAULT_EXPIRY_REFRESH_MARGIN_MS, Math.min(timeoutMs, MAX_TIMEOUT_MARGIN_MS) + EXTRA_RUN_BUFFER_MS);
}

/**
 * 解析 CodeBuddy OAuth 快照并构造供 `CODEBUDDY_AUTH_SNAPSHOT_PATH` 使用的只读无 refreshToken 会话载荷。
 */
export function buildCodebuddyHandoverSession(
  rawSnapshot: string | undefined,
  options?: { readonly now?: number; readonly minValidMs?: number },
): CodebuddyHandoverSessionResult {
  const meta = parseCodebuddySnapshotMeta(rawSnapshot);
  if (!meta) return { kind: 'missing' };
  if (meta.tokenEncrypted) return { kind: 'encrypted' };
  const session = meta.session;
  if (!session) return { kind: 'missing' };
  const rawAuth = rec(session.auth);
  const rawAccount = rec(session.account);
  if (!rawAuth || !rawAccount) return { kind: 'missing' };

  const now = options?.now ?? Date.now();
  const minValidMs = options?.minValidMs ?? DEFAULT_EXPIRY_REFRESH_MARGIN_MS;
  const hasUsableRefreshToken =
    Boolean(meta.refreshToken) && (meta.refreshExpiresAt === undefined || meta.refreshExpiresAt > now);

  const needsRefresh =
    !meta.accessToken || (meta.expiresAt !== undefined && meta.expiresAt <= now + minValidMs);

  if (needsRefresh) {
    if (hasUsableRefreshToken) {
      return {
        kind: 'needs-refresh',
        ...(meta.accessToken ? { accessToken: meta.accessToken } : {}),
        ...(meta.expiresAt !== undefined ? { expiresAt: meta.expiresAt } : {}),
        ...(meta.refreshExpiresAt !== undefined ? { refreshExpiresAt: meta.refreshExpiresAt } : {}),
        ...(meta.domain ? { domain: meta.domain } : {}),
      };
    }
    if (meta.expiresAt !== undefined && meta.expiresAt <= now) {
      return { kind: 'expired' };
    }
    if (!meta.accessToken) {
      return { kind: 'missing' };
    }
  }

  const sanitizedAuth: Record<string, unknown> = {
    ...rawAuth,
    refreshToken: '',
    lastRefreshTime: now,
  };
  if (Object.prototype.hasOwnProperty.call(sanitizedAuth, 'refresh_token')) {
    sanitizedAuth.refresh_token = '';
  }
  const sanitizedSession: Record<string, unknown> = {
    ...session,
    auth: sanitizedAuth,
  };

  return {
    kind: 'ready',
    payloadJson: JSON.stringify({ session: sanitizedSession }),
    accessToken: meta.accessToken!,
    ...(meta.expiresAt !== undefined ? { expiresAt: meta.expiresAt } : {}),
    ...(meta.domain ? { domain: meta.domain } : {}),
    hasRefreshToken: hasUsableRefreshToken,
  };
}

/** 仅对标准公有域名推断 `CODEBUDDY_INTERNET_ENVIRONMENT`，避免 `ProductEnvService` 预读磁盘判断环境失准。 */
export function inferCodebuddyInternetEnvFromDomain(domain: string | undefined): string | undefined {
  const trimmed = domain?.trim();
  if (!trimmed) return undefined;
  let host: string;
  try {
    const parsed = new URL(/^https?:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`);
    host = parsed.hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (host === 'tencent.sso.copilot.tencent.com' || host === 'tencent.sso.codebuddy.cn') {
    return 'ioa';
  }
  if (
    host === 'www.codebuddy.ai' ||
    host.endsWith('.codebuddy.ai') ||
    host === 'www.workbuddy.ai' ||
    host.endsWith('.workbuddy.ai')
  ) {
    return 'external';
  }
  if (host === 'www.codebuddy.cn' || host === 'codebuddy.cn') {
    return 'internal';
  }
  return undefined;
}

async function fileContains(filePath: string, needle: string): Promise<boolean> {
  try {
    const text = await readFile(filePath, 'utf8');
    return text.includes(needle);
  } catch {
    return false;
  }
}

async function pathIsFile(filePath: string): Promise<boolean> {
  return stat(filePath)
    .then((s) => s.isFile())
    .catch(() => false);
}

async function checkCodebuddyPackageBinDir(binDir: string): Promise<boolean> {
  const prefixFile = join(binDir, 'branded-env-prefix.cjs');
  if (!(await fileContains(prefixFile, 'CODEBUDDY_AUTH_SNAPSHOT_PATH'))) {
    return false;
  }
  const pkgRoot = dirname(binDir);
  const hasHeadless = await pathIsFile(join(pkgRoot, 'dist', 'codebuddy-headless.js'));
  if (hasHeadless) return true;
  return pathIsFile(join(pkgRoot, 'dist', 'codebuddy.js'));
}

/**
 * 特性探测：判断目标 `codebuddy` 可执行文件是否原生支持
 * `CODEBUDDY_CREDENTIALS_IN_MEMORY=1` + `CODEBUDDY_AUTH_SNAPSHOT_PATH`。
 * 结果按 `(realpath, mtimeMs, size)` 缓存，读取不超过 64KB，毫秒级返回。
 */
export async function supportsCodebuddyAuthSnapshotHandover(
  command: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const trimmed = command.trim();
  if (!trimmed) return false;
  const resolved = await realpath(trimmed).catch(() => trimmed);
  const info = await stat(resolved).catch(() => undefined);
  if (!info?.isFile()) return false;

  const cacheKey = `${resolved}\0${info.mtimeMs}\0${info.size}`;
  const cached = capabilityCache.get(cacheKey);
  if (cached !== undefined) return cached;

  let supported = false;
  try {
    const binDir = dirname(resolved);
    if (await checkCodebuddyPackageBinDir(binDir)) {
      supported = true;
    } else if (info.size <= 64 * 1024) {
      const content = await readFile(resolved, 'utf8').catch(() => '');
      if (
        content.includes('CODEBUDDY_AUTH_SNAPSHOT_PATH') &&
        content.includes('CODEBUDDY_CREDENTIALS_IN_MEMORY')
      ) {
        supported = true;
      } else {
        // Windows npm `.cmd` / `.ps1` shim 或跨平台包装脚本：定位相邻 `node_modules/@tencent-ai/codebuddy-code/bin`
        const candidateBinDirs = [
          join(binDir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin'),
          join(dirname(binDir), 'lib', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin'),
        ];
        if (platform === 'win32' || /\.(?:cmd|bat|ps1)$/iu.test(resolved)) {
          const pkgMatch = /["']?([^"'\r\n]*@tencent-ai[\\/]+codebuddy-code[\\/]+bin)[\\/]+codebuddy/iu.exec(content);
          if (pkgMatch?.[1]) {
            const cleaned = pkgMatch[1]
              .replace(/^%~dp0[\\/]?/iu, `${binDir}/`)
              .replace(/^\$basedir[\\/]?/iu, `${binDir}/`)
              .replace(/\\/gu, '/');
            candidateBinDirs.unshift(cleaned);
          }
        }
        for (const candidate of candidateBinDirs) {
          if (await checkCodebuddyPackageBinDir(candidate)) {
            supported = true;
            break;
          }
        }
      }
    }
  } catch {
    supported = false;
  }

  while (capabilityCache.size >= MAX_CAPABILITY_CACHE_ENTRIES) {
    const oldest = capabilityCache.keys().next().value;
    if (oldest === undefined) break;
    capabilityCache.delete(oldest);
  }
  capabilityCache.set(cacheKey, supported);
  return supported;
}

function handoverDirFor(storageRoot: string): string {
  return join(storageRoot, 'runtime', 'codebuddy-auth');
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

async function sweepStaleHandoverFiles(dir: string, now: number): Promise<void> {
  const lastSweep = lastSweepAtByDir.get(dir) ?? 0;
  if (now - lastSweep < SWEEP_INTERVAL_MS) return;
  lastSweepAtByDir.set(dir, now);

  const entries = await readdir(dir).catch(() => []);
  await Promise.all(
    entries
      .filter((name) => name.startsWith('handover-') && name.endsWith('.json'))
      .map(async (name) => {
        const fullPath = join(dir, name);
        const info = await stat(fullPath).catch(() => undefined);
        if (!info?.isFile()) return;
        const pidMatch = /^handover-(\d+)-/u.exec(name);
        const pid = pidMatch ? Number(pidMatch[1]) : 0;
        const staleByAge = now - info.mtimeMs > STALE_SNAPSHOT_MAX_AGE_MS;
        const deadOwner = pid > 0 && pid !== process.pid && !isPidAlive(pid) && now - info.mtimeMs > 60_000;
        if (staleByAge || deadOwner) {
          await rm(fullPath, { force: true }).catch(() => undefined);
        }
      }),
  );
}

/** 将只读会话快照原子落盘到受控 `0600` 临时文件，并返回幂等清理回调。 */
export async function writeCodebuddyHandoverSnapshotFile(
  storageRoot: string,
  payloadJson: string,
  now = Date.now(),
): Promise<{ readonly filePath: string; readonly cleanup: () => Promise<void> }> {
  const dir = handoverDirFor(storageRoot);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(dir, 0o700).catch(() => undefined);
  }
  void sweepStaleHandoverFiles(dir, now).catch(() => undefined);

  const filePath = join(dir, `handover-${process.pid}-${randomUUID()}.json`);
  await writeFile(filePath, payloadJson, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await chmod(filePath, 0o600).catch(() => undefined);
  }

  let cleaned = false;
  return {
    filePath,
    cleanup: async () => {
      if (cleaned) return;
      cleaned = true;
      await rm(filePath, { force: true }).catch(() => undefined);
    },
  };
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === 'string' && reason.trim() ? reason : 'Aborted');
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolveSleep, rejectSleep) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectSleep(abortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 获取按 `authDir` 隔离的进程内 FIFO 磁盘 OAuth 租约（降级模式与单飞 leader 刷新共用）。
 * 支持 `AbortSignal`：排队等待期间被中止会立即退出并清理队列项，绝不泄漏租约。
 */
export function acquireCodebuddyDiskOAuthLease(
  authDir: string,
  signal?: AbortSignal,
): Promise<() => void> {
  if (signal?.aborted) {
    return Promise.reject(abortError(signal));
  }
  const key = resolve(authDir);
  let state = diskOAuthLeases.get(key);
  if (!state) {
    state = { active: false, queue: [] };
    diskOAuthLeases.set(key, state);
  }

  const makeRelease = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = diskOAuthLeases.get(key);
      if (!cur) return;
      const next = cur.queue.shift();
      if (next) {
        next.grant();
      } else {
        cur.active = false;
        diskOAuthLeases.delete(key);
      }
    };
  };

  if (!state.active) {
    state.active = true;
    return Promise.resolve(makeRelease());
  }

  return new Promise<() => void>((resolveLease, rejectLease) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const idx = state!.queue.indexOf(entry);
      if (idx >= 0) state!.queue.splice(idx, 1);
      rejectLease(abortError(signal!));
    };
    const entry: LeaseQueueEntry = {
      grant: () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolveLease(makeRelease());
      },
      cancel: onAbort,
    };
    state!.queue.push(entry);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 跨进程互斥文件锁（`wx` 原子创建 + 死进程/超时锁自动回收），防止多窗口同时触发 OAuth 刷新。 */
async function withCrossProcessRefreshLock<T>(params: {
  readonly storageRoot: string;
  readonly lockKey: string;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly fn: () => Promise<T>;
}): Promise<T> {
  const { storageRoot, lockKey, signal, fn } = params;
  const nowFn = params.now ?? Date.now;
  const dir = handoverDirFor(storageRoot);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(dir, 0o700).catch(() => undefined);
  }
  const hash = createHash('sha256').update(lockKey).digest('hex').slice(0, 16);
  const lockPath = join(dir, `refresh-${hash}.lock`);
  const deadline = nowFn() + CROSS_PROCESS_LOCK_MAX_WAIT_MS;
  let acquired = false;

  while (true) {
    if (signal?.aborted) throw abortError(signal);
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: nowFn() }), 'utf8');
      } finally {
        await handle.close().catch(() => undefined);
      }
      acquired = true;
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST') {
        // 文件系统不支持 wx 锁时退化为仅进程内互斥，不阻断主流程
        break;
      }
      const lockInfo = await stat(lockPath).catch(() => undefined);
      let isStale = false;
      if (lockInfo) {
        const raw = await readFile(lockPath, 'utf8').catch(() => '');
        let pid = 0;
        let createdAt = lockInfo.mtimeMs;
        try {
          const parsed = JSON.parse(raw) as { pid?: unknown; createdAt?: unknown };
          if (typeof parsed.pid === 'number') pid = parsed.pid;
          if (typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt)) {
            createdAt = parsed.createdAt;
          }
        } catch {
          // ignore malformed lock file
        }
        const age = nowFn() - createdAt;
        if (age > CROSS_PROCESS_LOCK_STALE_MS || (pid > 0 && pid !== process.pid && !isPidAlive(pid))) {
          isStale = true;
        }
      }
      if (isStale) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
      if (nowFn() >= deadline) {
        break;
      }
      await sleepAbortable(CROSS_PROCESS_LOCK_POLL_MS, signal);
    }
  }

  try {
    return await fn();
  } finally {
    if (acquired) {
      await unlink(lockPath).catch(() => undefined);
    }
  }
}

export function codebuddyAccountKey(
  accountId: string,
  env?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): string {
  return `${resolve(codebuddyAuthDir(env, platform))}\0${accountId}`;
}

/** 记录某账号最近一次在只读内存交接模式下遭遇 401 的 accessToken，供下次重启拉起时触发单飞刷新。 */
export function markCodebuddyAccessTokenRejected(
  accountKey: string,
  accessToken: string | undefined,
  now = Date.now(),
): void {
  const token = accessToken?.trim();
  if (!token) return;
  rejectedTokensByAccount.set(accountKey, { token, at: now });
}

export function getRejectedCodebuddyAccessToken(accountKey: string, now = Date.now()): string | undefined {
  const entry = rejectedTokensByAccount.get(accountKey);
  if (!entry) return undefined;
  if (now - entry.at > REJECTED_TOKEN_TTL_MS) {
    rejectedTokensByAccount.delete(accountKey);
    return undefined;
  }
  return entry.token;
}

export function clearRejectedCodebuddyAccessToken(accountKey: string, token?: string): void {
  if (!token) {
    rejectedTokensByAccount.delete(accountKey);
    return;
  }
  if (rejectedTokensByAccount.get(accountKey)?.token === token) {
    rejectedTokensByAccount.delete(accountKey);
  }
}

export interface LeaderRefreshParams {
  readonly command: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly beforeSnapshot: string | undefined;
  readonly signal?: AbortSignal;
  readonly platform: NodeJS.Platform;
  readonly log?: (line: string) => void;
}

async function defaultRunLeaderRefresh(params: LeaderRefreshParams): Promise<string | undefined> {
  const { command, cwd, env, beforeSnapshot, signal, platform, log } = params;
  const beforeMeta = parseCodebuddySnapshotMeta(beforeSnapshot);
  const cleanEnv: Record<string, string | undefined> = { ...env };
  delete cleanEnv.CODEBUDDY_CREDENTIALS_IN_MEMORY;
  delete cleanEnv.CODEBUDDY_AUTH_SNAPSHOT_PATH;
  delete cleanEnv.CODEBUDDY_AUTH_SESSION_FILE_DESCRIPTOR;
  delete cleanEnv.CODEBUDDY_AUTH_TOKEN_FILE_DESCRIPTOR;
  delete cleanEnv.CODEBUDDY_API_KEY_FILE_DESCRIPTOR;

  let exited = false;
  const conn = new CodebuddyConnection({
    command,
    cwd,
    env: cleanEnv,
    onControlRequest: async () => ({ allowed: false, message: 'OAuth refresh leader' }),
    onEvent: () => undefined,
    onExit: () => {
      exited = true;
    },
    ...(log ? { log } : {}),
  });

  const onAbort = () => {
    void conn.dispose().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    await conn.start();
    // 发起轻量 initialize，驱动 CLI AuthenticationManager 完成一次正常的单飞 OAuth 续期落盘
    void conn.sendControlRequest({ subtype: 'initialize' }, LEADER_REFRESH_TIMEOUT_MS).catch(() => undefined);

    const deadline = Date.now() + LEADER_REFRESH_TIMEOUT_MS;
    while (!exited && !signal?.aborted && Date.now() < deadline) {
      const currentDisk = (await readCodebuddyDiskAuthSnapshot(cleanEnv, platform))?.trim();
      if (currentDisk && currentDisk !== beforeSnapshot?.trim()) {
        const curMeta = parseCodebuddySnapshotMeta(currentDisk);
        const tokenUpdated =
          Boolean(curMeta?.accessToken) &&
          (curMeta?.accessToken !== beforeMeta?.accessToken ||
            (curMeta?.lastRefreshTime ?? 0) > (beforeMeta?.lastRefreshTime ?? 0) ||
            (curMeta?.expiresAt ?? 0) > (beforeMeta?.expiresAt ?? 0));
        if (tokenUpdated) {
          return currentDisk;
        }
      }
      await sleepAbortable(LEADER_POLL_INTERVAL_MS, signal).catch(() => undefined);
    }
    return (await readCodebuddyDiskAuthSnapshot(cleanEnv, platform))?.trim();
  } catch (error) {
    log?.(`CodeBuddy 单飞 OAuth 续期 leader 启动失败：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await conn.dispose().catch(() => undefined);
  }
}

async function resolveBestSnapshotForAccount(params: {
  readonly accountId: string;
  readonly currentSlotOwner?: string;
  readonly secrets?: SecretStore;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
}): Promise<{ readonly snapshot?: string; readonly diskBelongsToAccount: boolean }> {
  const { accountId, currentSlotOwner, secrets, env, platform } = params;
  const isSys = isSystemAccountId(accountId);
  const slotKey = accountSlotSecretKey(accountId);
  const storedSlot = secrets ? (await secrets.get(slotKey))?.trim() : undefined;
  const diskBelongsToAccount = isSys
    ? !currentSlotOwner || currentSlotOwner === accountId
    : currentSlotOwner === accountId;

  if (!diskBelongsToAccount) {
    return { ...(storedSlot ? { snapshot: storedSlot } : {}), diskBelongsToAccount: false };
  }

  const diskRaw = (await readCodebuddyDiskAuthSnapshot(env, platform))?.trim();
  if (!diskRaw) {
    return { ...(storedSlot ? { snapshot: storedSlot } : {}), diskBelongsToAccount: true };
  }
  if (!storedSlot) {
    return { snapshot: diskRaw, diskBelongsToAccount: true };
  }

  const diskPreferred =
    (isSys || codebuddySnapshotsSameAccount(storedSlot, diskRaw)) &&
    isNotOlderCodebuddySnapshot(diskRaw, storedSlot);
  if (diskPreferred) {
    if (secrets && diskRaw !== storedSlot) {
      await secrets.store(slotKey, diskRaw).catch(() => undefined);
    }
    return { snapshot: diskRaw, diskBelongsToAccount: true };
  }
  return { snapshot: storedSlot, diskBelongsToAccount: true };
}

export interface PrepareCodebuddyOAuthLaunchParams {
  readonly command: string;
  readonly accountId: string;
  readonly account?: AccountConfig;
  readonly storageRoot: string;
  readonly cwd?: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly secrets?: SecretStore;
  readonly currentSlotOwner?: string;
  readonly validAccountIds?: ReadonlySet<string>;
  readonly isOtherDiskSlotAccountRunning?: () => boolean;
  readonly onActivatedDiskSlot?: (accountId: string) => void;
  /**
   * 降级到磁盘 OAuth 模式时是否在整个进程生命周期持有互斥租约：
   * - `true`：后台子会话、定时任务、Circle Bot、启动探测等有限生命周期进程（保证并发度=1）；
   * - `false`：长驻交互标签页（仅串行化槽位切换，避免空闲标签页死锁其他任务）。
   */
  readonly holdLeaseForRun?: boolean;
  readonly timeoutMs?: number;
  readonly forceRefreshRejectedToken?: string;
  readonly signal?: AbortSignal;
  readonly log?: (line: string) => void;
  readonly platform?: NodeJS.Platform;
  /** 测试注入点。 */
  readonly supportsHandover?: (command: string, platform: NodeJS.Platform) => Promise<boolean>;
  readonly runLeaderRefresh?: (params: LeaderRefreshParams) => Promise<string | undefined>;
  readonly now?: () => number;
}

export interface PrepareCodebuddyOAuthLaunchResult {
  readonly mode: 'none' | 'handover' | 'disk-serialized';
  readonly env: Record<string, string | undefined>;
  readonly usedCodebuddyDiskSlot?: boolean;
  readonly handoverAccessToken?: string;
  readonly cleanup?: () => Promise<void>;
}

/**
 * 为任意 CodeBuddy 进程准备防 OAuth 轮换竞争的认证环境：
 * 1. 非 OAuth（API Key / 第三方服务商代理 / 显式 CODEBUDDY_AUTH_TOKEN）直接透传；
 * 2. CLI 支持内存快照交接且存在明文 OAuth 凭据时，必要时单飞续期一次，再以无 `refreshToken` 的 `0600`
 *    临时快照 + `CODEBUDDY_CREDENTIALS_IN_MEMORY=1` 放行并发；
 * 3. 否则安全降级到受 `acquireCodebuddyDiskOAuthLease` 串行保护的磁盘槽位模式。
 */
export async function prepareCodebuddyOAuthLaunch(
  params: PrepareCodebuddyOAuthLaunchParams,
): Promise<PrepareCodebuddyOAuthLaunchResult> {
  const {
    command,
    accountId,
    account,
    storageRoot,
    cwd,
    baseEnv,
    secrets,
    currentSlotOwner,
    validAccountIds,
    isOtherDiskSlotAccountRunning,
    onActivatedDiskSlot,
    holdLeaseForRun = true,
    timeoutMs,
    forceRefreshRejectedToken,
    signal,
    log,
    platform = process.platform,
    supportsHandover = supportsCodebuddyAuthSnapshotHandover,
    runLeaderRefresh = defaultRunLeaderRefresh,
    now = Date.now,
  } = params;

  const cleanEnv: Record<string, string | undefined> = { ...baseEnv };
  // 防止宿主残留的内存交接环境变量污染本次启动决策
  delete cleanEnv.CODEBUDDY_CREDENTIALS_IN_MEMORY;
  delete cleanEnv.CODEBUDDY_AUTH_SNAPSHOT_PATH;
  delete cleanEnv.CODEBUDDY_AUTH_SESSION_FILE_DESCRIPTOR;
  delete cleanEnv.CODEBUDDY_AUTH_TOKEN_FILE_DESCRIPTOR;
  delete cleanEnv.CODEBUDDY_API_KEY_FILE_DESCRIPTOR;

  // 1. 静态 API Key / 自定义 Auth Token / 第三方代理端点不走 OAuth 磁盘槽位，无需交接或串行化
  if (
    cleanEnv.CODEBUDDY_API_KEY?.trim() ||
    cleanEnv.CODEBUDDY_AUTH_TOKEN?.trim() ||
    cleanEnv.CODEBUDDY_BASE_URL?.trim()
  ) {
    return { mode: 'none', env: cleanEnv };
  }

  const authDir = codebuddyAuthDir(cleanEnv, platform);
  const accKey = codebuddyAccountKey(accountId, cleanEnv, platform);
  const minValidMs = computeCodebuddyMinValidMs(timeoutMs);
  const effectiveRejectedToken = forceRefreshRejectedToken?.trim() || getRejectedCodebuddyAccessToken(accKey, now());

  const handoverSupported = await supportsHandover(command, platform).catch(() => false);
  if (handoverSupported) {
    let { snapshot } = await resolveBestSnapshotForAccount({
      accountId,
      ...(currentSlotOwner ? { currentSlotOwner } : {}),
      ...(secrets ? { secrets } : {}),
      env: cleanEnv,
      platform,
    });

    let evaluated = buildCodebuddyHandoverSession(snapshot, { now: now(), minValidMs });
    const tokenWasRejected =
      evaluated.kind === 'ready' &&
      Boolean(effectiveRejectedToken) &&
      evaluated.accessToken === effectiveRejectedToken &&
      evaluated.hasRefreshToken;

    if (evaluated.kind === 'needs-refresh' || tokenWasRejected) {
      const targetToken =
        evaluated.kind === 'ready' || evaluated.kind === 'needs-refresh' ? (evaluated.accessToken ?? '') : '';
      const failKey = `${accKey}\0${targetToken}`;
      const lastFailAt = recentFailedRefreshes.get(failKey) ?? 0;
      const inFailCooldown = lastFailAt > 0 && now() - lastFailAt < FAILED_REFRESH_COOLDOWN_MS;

      if (!inFailCooldown) {
        const refreshed = await refreshCodebuddyOAuthSingleFlight({
          accKey,
          authDir,
          accountId,
          ...(account ? { account } : {}),
          command,
          cwd: cwd || storageRoot,
          storageRoot,
          env: cleanEnv,
          ...(secrets ? { secrets } : {}),
          ...(currentSlotOwner ? { currentSlotOwner } : {}),
          ...(validAccountIds ? { validAccountIds } : {}),
          ...(isOtherDiskSlotAccountRunning ? { isOtherDiskSlotAccountRunning } : {}),
          ...(onActivatedDiskSlot ? { onActivatedDiskSlot } : {}),
          minValidMs,
          ...(effectiveRejectedToken ? { rejectedAccessToken: effectiveRejectedToken } : {}),
          ...(signal ? { signal } : {}),
          ...(log ? { log } : {}),
          platform,
          runLeaderRefresh,
          now,
        });
        if (refreshed) {
          snapshot = refreshed;
          evaluated = buildCodebuddyHandoverSession(snapshot, { now: now(), minValidMs });
          if (evaluated.kind === 'ready' && (!effectiveRejectedToken || evaluated.accessToken !== effectiveRejectedToken)) {
            clearRejectedCodebuddyAccessToken(accKey, effectiveRejectedToken);
            recentFailedRefreshes.delete(failKey);
          } else {
            recentFailedRefreshes.set(failKey, now());
          }
        } else {
          recentFailedRefreshes.set(failKey, now());
        }
      }
    }

    if (evaluated.kind === 'ready') {
      const materialized = await writeCodebuddyHandoverSnapshotFile(storageRoot, evaluated.payloadJson, now());
      const launchEnv: Record<string, string | undefined> = {
        ...cleanEnv,
        CODEBUDDY_CREDENTIALS_IN_MEMORY: '1',
        CODEBUDDY_AUTH_SNAPSHOT_PATH: materialized.filePath,
      };
      if (!launchEnv.CODEBUDDY_INTERNET_ENVIRONMENT) {
        const inferred = inferCodebuddyInternetEnvFromDomain(evaluated.domain);
        if (inferred) launchEnv.CODEBUDDY_INTERNET_ENVIRONMENT = inferred;
      }
      return {
        mode: 'handover',
        env: launchEnv,
        usedCodebuddyDiskSlot: false,
        handoverAccessToken: evaluated.accessToken,
        cleanup: materialized.cleanup,
      };
    }

    // 未登录且无任何凭据：不阻塞并发，交由 CLI 按常规路径给出未登录提示
    if (evaluated.kind === 'missing') {
      return { mode: 'none', env: cleanEnv };
    }
  }

  // 降级路径（旧版 CLI 或系统钥匙串加密凭据）：按 authDir 串行化磁盘 OAuth 槽位访问，杜绝多进程并发 refresh 竞争
  const switchingDifferentAccount = Boolean(currentSlotOwner && currentSlotOwner !== accountId);
  if (switchingDifferentAccount && !isSystemAccountId(accountId) && isOtherDiskSlotAccountRunning?.()) {
    throw new Error(
      `CodeBuddy is running an active reply on another account; cannot switch OAuth slot to "${account?.label ?? accountId}".`,
    );
  }

  const releaseLease = await acquireCodebuddyDiskOAuthLease(authDir, signal);
  let usedDiskSlot = false;
  try {
    if (secrets) {
      const sw = await switchCodebuddyCredentialSlot({
        targetAccountId: accountId,
        ...(currentSlotOwner ? { previousAccountId: currentSlotOwner } : {}),
        ...(validAccountIds ? { validAccountIds } : {}),
        secrets,
        env: cleanEnv,
        platform,
      });
      if (sw.activated && !sw.usedApiKey) {
        usedDiskSlot = true;
        onActivatedDiskSlot?.(accountId);
      }
    }
  } catch (error) {
    releaseLease();
    throw error;
  }

  if (!holdLeaseForRun) {
    releaseLease();
    return {
      mode: 'disk-serialized',
      env: cleanEnv,
      ...(usedDiskSlot ? { usedCodebuddyDiskSlot: true } : {}),
    };
  }

  let released = false;
  return {
    mode: 'disk-serialized',
    env: cleanEnv,
    ...(usedDiskSlot ? { usedCodebuddyDiskSlot: true } : {}),
    cleanup: async () => {
      if (released) return;
      released = true;
      releaseLease();
    },
  };
}

async function refreshCodebuddyOAuthSingleFlight(params: {
  readonly accKey: string;
  readonly authDir: string;
  readonly accountId: string;
  readonly account?: AccountConfig;
  readonly command: string;
  readonly cwd: string;
  readonly storageRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly secrets?: SecretStore;
  readonly currentSlotOwner?: string;
  readonly validAccountIds?: ReadonlySet<string>;
  readonly isOtherDiskSlotAccountRunning?: () => boolean;
  readonly onActivatedDiskSlot?: (accountId: string) => void;
  readonly minValidMs: number;
  readonly rejectedAccessToken?: string;
  readonly signal?: AbortSignal;
  readonly log?: (line: string) => void;
  readonly platform: NodeJS.Platform;
  readonly runLeaderRefresh: (params: LeaderRefreshParams) => Promise<string | undefined>;
  readonly now: () => number;
}): Promise<string | undefined> {
  const { accKey, signal } = params;
  const existing = inFlightRefreshes.get(accKey);
  if (existing) {
    if (!signal) return existing;
    return await new Promise<string | undefined>((resolveWait, rejectWait) => {
      if (signal.aborted) {
        rejectWait(abortError(signal));
        return;
      }
      const onAbort = () => rejectWait(abortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
      existing.then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          resolveWait(val);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          rejectWait(err);
        },
      );
    });
  }

  const task = (async (): Promise<string | undefined> => {
    return await withCrossProcessRefreshLock({
      storageRoot: params.storageRoot,
      lockKey: accKey,
      ...(signal ? { signal } : {}),
      now: params.now,
      fn: async () => {
        // 二次检查：等待锁期间可能已有同进程或另一 IDE 窗口完成了续期
        const rechecked = await resolveBestSnapshotForAccount({
          accountId: params.accountId,
          ...(params.currentSlotOwner ? { currentSlotOwner: params.currentSlotOwner } : {}),
          ...(params.secrets ? { secrets: params.secrets } : {}),
          env: params.env,
          platform: params.platform,
        });
        const recheckedEval = buildCodebuddyHandoverSession(rechecked.snapshot, {
          now: params.now(),
          minValidMs: params.minValidMs,
        });
        if (
          recheckedEval.kind === 'ready' &&
          (!params.rejectedAccessToken || recheckedEval.accessToken !== params.rejectedAccessToken)
        ) {
          return rechecked.snapshot;
        }

        // 若目标账号不是当前磁盘槽位持有者且另一账号正在占用磁盘槽位运行，禁止强行替换磁盘槽位
        const switchingDifferentAccount = Boolean(
          params.currentSlotOwner && params.currentSlotOwner !== params.accountId,
        );
        if (switchingDifferentAccount && params.isOtherDiskSlotAccountRunning?.()) {
          params.log?.(
            `CodeBuddy 另一账号正在活跃运行，跳过对账号 ${params.account?.label ?? params.accountId} 的磁盘 OAuth 续期`,
          );
          return undefined;
        }

        const releaseLease = await acquireCodebuddyDiskOAuthLease(params.authDir, signal);
        try {
          if (params.secrets) {
            const sw = await switchCodebuddyCredentialSlot({
              targetAccountId: params.accountId,
              ...(params.currentSlotOwner ? { previousAccountId: params.currentSlotOwner } : {}),
              ...(params.validAccountIds ? { validAccountIds: params.validAccountIds } : {}),
              secrets: params.secrets,
              env: params.env,
              platform: params.platform,
            });
            if (sw.activated && !sw.usedApiKey) {
              params.onActivatedDiskSlot?.(params.accountId);
            }
          }

          const beforeDisk = (await readCodebuddyDiskAuthSnapshot(params.env, params.platform))?.trim();
          const refreshed = (
            await params.runLeaderRefresh({
              command: params.command,
              cwd: params.cwd,
              env: params.env,
              beforeSnapshot: beforeDisk,
              ...(signal ? { signal } : {}),
              platform: params.platform,
              ...(params.log ? { log: params.log } : {}),
            })
          )?.trim();

          if (refreshed && params.secrets) {
            const slotKey = accountSlotSecretKey(params.accountId);
            const existingSecret = (await params.secrets.get(slotKey))?.trim();
            if (
              !existingSecret ||
              ((isSystemAccountId(params.accountId) || codebuddySnapshotsSameAccount(existingSecret, refreshed)) &&
                isNotOlderCodebuddySnapshot(refreshed, existingSecret))
            ) {
              await params.secrets.store(slotKey, refreshed).catch(() => undefined);
            }
          }
          return refreshed || beforeDisk;
        } finally {
          releaseLease();
        }
      },
    });
  })().finally(() => {
    if (inFlightRefreshes.get(accKey) === task) {
      inFlightRefreshes.delete(accKey);
    }
  });

  inFlightRefreshes.set(accKey, task);
  return task;
}

/** 仅供测试清理模块级缓存状态。 */
export function resetCodebuddyHandoverStateForTests(): void {
  capabilityCache.clear();
  lastSweepAtByDir.clear();
  inFlightRefreshes.clear();
  recentFailedRefreshes.clear();
  rejectedTokensByAccount.clear();
  diskOAuthLeases.clear();
}
