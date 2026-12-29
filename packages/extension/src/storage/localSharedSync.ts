/**
 * 本机跨客户端实时双向同步引擎（VS Code 插件 ↔ Windows/macOS/Linux 桌面端 ↔ JetBrains Sidecar）：
 * - 默认共享目录：`~/.halo/shared`（支持 `HARNESS_DECK_SHARED_DIR` 覆盖、`HARNESS_DECK_DISABLE_LOCAL_SYNC=1` 禁用）；
 * - 实时同步四大非敏感数据域：配置（`settings-sync.json`）、全局状态/定时任务/会话元数据（`global-state-sync.json`）、
 *   长期记忆（`memory.json`，由 `MemoryStore` 直接共享监听）以及定时任务跨进程防重入执行锁；
 * - 严禁同步明文 API Key / OAuth Token 等敏感凭据（凭据仍由各端系统加密凭据库保管，跨端加密迁移请走 `ConfigSyncService`）；
 * - 采用每键 LWW 时间戳 + 磁盘 Read-Modify-Write 原子合并（带 Windows `EPERM`/`EBUSY` 重试）+ `fs.watch`（WSL 9P 路径自动辅以低频 `stat` 兜底），
 *   首次接入自动按 id/key 无损合并老数据，后续增删改毫秒级同步且防回环、防覆盖。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { KeyValueStore, SettingsStore } from '../host/HostPlatform.ts';

const SYNC_ENVELOPE_VERSION = 1;
const WATCH_DEBOUNCE_MS = 80;
const WSL_POLL_INTERVAL_MS = 1_500;
const FLUSH_DEBOUNCE_MS = 15;
const MAX_DELETED_SESSIONS = 500;
const SETTINGS_INIT_MARKER_KEY = 'harnessDeck.localSync.settingsInitialized.v1';
const GLOBAL_STATE_INIT_MARKER_KEY = 'harnessDeck.localSync.globalStateInitialized.v1';

/** 允许本机跨端实时同步的全局配置键（相对 `harnessDeck.` 前缀）。 */
export const SYNCED_SETTING_KEYS: readonly string[] = [
  'defaultBackend',
  'dsh.path',
  'dsh.profile',
  'zcode.path',
  'claude.path',
  'pi.path',
  'codex.path',
  'codebuddy.path',
  'backends',
  'acpRegistryUrl',
  'context.includeActiveEditor',
  'ui.theme',
  'ui.preset',
  'ui.highContrast',
  'ui.motion',
  'ui.fontSize',
  'ui.fontFamily',
  'ui.lineHeight',
  'ui.paragraphSpacing',
  'ui.contentWidth',
  'ui.codeFontFamily',
  'ui.terminalFontSize',
  'ui.terminalLineHeight',
  'ui.showTurnChanges',
  'ui.language',
  'quota.enabled',
  'sessions.expirationDays',
  'notifications',
  'backendTrace',
  'schedules',
  'chatCommands',
  'projects',
  'mcpServers',
  'providers',
  'protocolGateway',
  'accounts',
  'backendChannels',
  'orchestration',
  'power.keepAwakeWhileRunning',
  'browser.executablePath',
] as const;

export const SYNCED_SETTING_KEY_SET: ReadonlySet<string> = new Set(SYNCED_SETTING_KEYS);

/** 需要本机跨端实时同步的 `globalState` 键白名单（定时任务、会话元数据、自定义智能体、路由/场景等非敏感状态）。 */
export const SYNCED_GLOBAL_STATE_KEYS: readonly string[] = [
  'harnessDeck.hub.schedules',
  'harnessDeck.hub.automationSeenIds',
  'harnessDeck.hub.sessionRegistry',
  'harnessDeck.hub.deletedSessions',
  'harnessDeck.hub.agents',
  'harnessDeck.recentProjects',
  'harnessDeck.sessionChannels',
  'harnessDeck.routingGroups',
  'harnessDeck.sceneProfiles',
  'harnessDeck.accountAutomation',
  'harnessDeck.systemAccountLabels',
  'harnessDeck.hiddenSystemAccounts',
  'harnessDeck.browser.aiEnabled',
  'harnessDeck.streamContinuationEnabled',
  'harnessDeck.privacyMasking',
  'harnessDeck.usageBudget',
] as const;

export const SYNCED_GLOBAL_STATE_KEY_SET: ReadonlySet<string> = new Set(SYNCED_GLOBAL_STATE_KEYS);

export interface SharedSyncRecord {
  readonly value?: unknown;
  readonly deleted?: true;
  readonly updatedAt: number;
  readonly source: string;
}

export interface SharedSyncEnvelope {
  readonly version: 1;
  readonly entries: Record<string, SharedSyncRecord>;
}

let atomicTmpSeq = 0;

/** 解析本机跨端共享同步根目录；支持 `HARNESS_DECK_SHARED_DIR` 覆盖与 `HARNESS_DECK_DISABLE_LOCAL_SYNC=1` 禁用。 */
export function resolveLocalSharedDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string | undefined {
  if (env.HARNESS_DECK_DISABLE_LOCAL_SYNC === '1') return undefined;
  const explicit = env.HARNESS_DECK_SHARED_DIR?.trim();
  if (explicit) return resolve(explicit);
  if (env.VITEST) return undefined;
  return join(home, '.halo', 'shared');
}

function isWslDrvFsPath(filePath: string): boolean {
  return process.platform === 'linux' && /^\/mnt\/[a-z](?:\/|$)/iu.test(filePath);
}

function isRetryableRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveTimer) => {
    const t = setTimeout(resolveTimer, ms);
    t.unref?.();
  });
}

/**
 * 轻量跨进程排他文件锁（基于 `O_CREAT | O_EXCL` 原子建锁，带陈旧锁回收与退避重试）：
 * - 保障多进程对同一共享 JSON 执行 Read-Modify-Write 时的严格串行化，彻底消除同毫秒并发丢写。
 */
export async function withFileLock<T>(
  targetFilePath: string,
  fn: () => Promise<T>,
  options: { readonly staleMs?: number; readonly timeoutMs?: number } = {},
): Promise<T> {
  const lockPath = `${targetFilePath}.lock`;
  const staleMs = options.staleMs ?? 10_000;
  const timeoutMs = options.timeoutMs ?? 5_000;
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  let delayMs = 8;

  while (!acquired) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(`${process.pid}:${Date.now()}`, 'utf8');
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST' && !isRetryableRenameError(error)) {
        throw error;
      }
      // 检测陈旧锁（进程已死或超过 staleMs）
      try {
        const st = await stat(lockPath);
        const raw = await readFile(lockPath, 'utf8').catch(() => '');
        const pid = Number(raw.split(':')[0]);
        const ageMs = Date.now() - st.mtimeMs;
        if (ageMs > staleMs || (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !isPidAlive(pid))) {
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch {
        // 锁文件已被持有者释放，立即重试
        continue;
      }
      if (Date.now() >= deadline) {
        // 超时兜底：避免极端情况永久死锁，强制进入执行
        break;
      }
      await sleep(delayMs);
      delayMs = Math.min(60, Math.round(delayMs * 1.5));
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

/** Windows 友好的原子写入（tmp + rename，遇杀软/另一进程短时句柄占用自动退避重试）。 */
export async function atomicWriteFileWithRetry(filePath: string, serialized: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `.${basename(filePath)}.${process.pid}.${++atomicTmpSeq}.${randomBytes(3).toString('hex')}.tmp`);
  await writeFile(tmpPath, serialized, 'utf8');
  let delayMs = 15;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rename(tmpPath, filePath);
      return;
    } catch (error) {
      if (!isRetryableRenameError(error) || attempt === 4) {
        await rm(tmpPath, { force: true }).catch(() => undefined);
        throw error;
      }
      await sleep(delayMs);
      delayMs *= 2;
    }
  }
}

function parseEnvelope(raw: string): SharedSyncEnvelope {
  if (!raw.trim()) return { version: SYNC_ENVELOPE_VERSION, entries: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<SharedSyncEnvelope>;
    if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object') {
      return { version: SYNC_ENVELOPE_VERSION, entries: {} };
    }
    const entries: Record<string, SharedSyncRecord> = {};
    for (const [k, v] of Object.entries(parsed.entries)) {
      if (!v || typeof v !== 'object') continue;
      const rec = v as Partial<SharedSyncRecord>;
      if (typeof rec.updatedAt !== 'number' || !Number.isFinite(rec.updatedAt)) continue;
      if (typeof rec.source !== 'string' || !rec.source) continue;
      entries[k] = {
        ...(rec.deleted === true ? { deleted: true as const } : { value: rec.value }),
        updatedAt: rec.updatedAt,
        source: rec.source,
      };
    }
    return { version: SYNC_ENVELOPE_VERSION, entries };
  } catch {
    return { version: SYNC_ENVELOPE_VERSION, entries: {} };
  }
}

function readEnvelopeSync(filePath: string): { readonly raw: string; readonly envelope: SharedSyncEnvelope } {
  try {
    const raw = readFileSync(filePath, 'utf8');
    return { raw, envelope: parseEnvelope(raw) };
  } catch {
    return { raw: '', envelope: { version: SYNC_ENVELOPE_VERSION, entries: {} } };
  }
}

async function readEnvelopeAsync(filePath: string): Promise<{ readonly raw: string; readonly envelope: SharedSyncEnvelope }> {
  try {
    const raw = await readFile(filePath, 'utf8');
    return { raw, envelope: parseEnvelope(raw) };
  } catch {
    return { raw: '', envelope: { version: SYNC_ENVELOPE_VERSION, entries: {} } };
  }
}

function stableJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function normalizePathForKey(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/u, '');
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/** 首次接入同步时按 id 合并数组型集合（如 providers / accounts / mcpServers / backends），避免覆盖老数据。 */
function mergeArrayById(sharedVal: unknown, localVal: unknown): unknown {
  if (!Array.isArray(sharedVal)) return localVal;
  if (!Array.isArray(localVal)) return sharedVal;
  const byId = new Map<string, unknown>();
  const extras: unknown[] = [];
  for (const item of sharedVal) {
    const id = item && typeof item === 'object' ? (item as { id?: unknown }).id : undefined;
    if (typeof id === 'string' && id) byId.set(id, item);
    else extras.push(item);
  }
  for (const item of localVal) {
    const id = item && typeof item === 'object' ? (item as { id?: unknown }).id : undefined;
    if (typeof id === 'string' && id) {
      if (!byId.has(id)) byId.set(id, item);
    } else if (!extras.some((existing) => stableJsonEqual(existing, item))) {
      extras.push(item);
    }
  }
  return [...byId.values(), ...extras];
}

/** 首次接入同步时按 key 合并 Map 型配置（如 projects / backendChannels），共享值优先、保留本地独有项。 */
function mergeRecordShallow(sharedVal: unknown, localVal: unknown): unknown {
  if (!sharedVal || typeof sharedVal !== 'object' || Array.isArray(sharedVal)) return localVal;
  if (!localVal || typeof localVal !== 'object' || Array.isArray(localVal)) return sharedVal;
  return {
    ...(localVal as Record<string, unknown>),
    ...(sharedVal as Record<string, unknown>),
  };
}

function mergeSettingOnFirstSync(key: string, sharedVal: unknown, localVal: unknown): unknown {
  if (key === 'providers' || key === 'accounts' || key === 'mcpServers' || key === 'backends') {
    return mergeArrayById(sharedVal, localVal);
  }
  if (key === 'projects' || key === 'backendChannels') {
    return mergeRecordShallow(sharedVal, localVal);
  }
  return sharedVal;
}

interface SessionRegistryItemLike {
  readonly id?: unknown;
  readonly backendId?: unknown;
  readonly updatedAt?: unknown;
  readonly title?: unknown;
  readonly [key: string]: unknown;
}

function sessionKeyOf(item: unknown): string | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const r = item as SessionRegistryItemLike;
  if (typeof r.backendId !== 'string' || typeof r.id !== 'string' || !r.backendId || !r.id) return undefined;
  return `${r.backendId}:${r.id}`;
}

function sessionUpdatedAtOf(item: unknown): number {
  if (!item || typeof item !== 'object') return 0;
  const ts = (item as SessionRegistryItemLike).updatedAt;
  return typeof ts === 'number' && Number.isFinite(ts) ? ts : 0;
}

function mergeDeletedSessions(a: unknown, b: unknown): string[] {
  const out = new Set<string>();
  for (const list of [a, b]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string' && item.includes(':')) out.add(item);
    }
  }
  const arr = [...out];
  return arr.length > MAX_DELETED_SESSIONS ? arr.slice(-MAX_DELETED_SESSIONS) : arr;
}

function mergeSessionRegistry(
  diskVal: unknown,
  incomingVal: unknown,
  removedKeys: ReadonlySet<string>,
  deletedKeys: ReadonlySet<string>,
): unknown[] {
  const merged = new Map<string, unknown>();
  if (Array.isArray(diskVal)) {
    for (const item of diskVal) {
      const k = sessionKeyOf(item);
      if (!k || removedKeys.has(k) || deletedKeys.has(k)) continue;
      merged.set(k, item);
    }
  }
  if (Array.isArray(incomingVal)) {
    for (const item of incomingVal) {
      const k = sessionKeyOf(item);
      if (!k || deletedKeys.has(k)) continue;
      const existing = merged.get(k);
      if (!existing || sessionUpdatedAtOf(item) >= sessionUpdatedAtOf(existing)) {
        merged.set(k, item);
      }
    }
  }
  return [...merged.values()];
}

function mergeRecentProjectsOnFirstSync(sharedVal: unknown, localVal: unknown): unknown {
  if (!Array.isArray(sharedVal)) return localVal;
  if (!Array.isArray(localVal)) return sharedVal;
  const byPath = new Map<string, { path: string; lastOpenedAt?: number; [k: string]: unknown }>();
  for (const list of [localVal, sharedVal]) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { path?: unknown; lastOpenedAt?: unknown; [k: string]: unknown };
      if (typeof rec.path !== 'string' || !rec.path.trim()) continue;
      const key = normalizePathForKey(rec.path);
      const prev = byPath.get(key);
      const nextTs = typeof rec.lastOpenedAt === 'number' ? rec.lastOpenedAt : 0;
      const prevTs = prev && typeof prev.lastOpenedAt === 'number' ? prev.lastOpenedAt : 0;
      if (!prev || nextTs >= prevTs) {
        byPath.set(key, rec as { path: string; lastOpenedAt?: number });
      }
    }
  }
  return [...byPath.values()].sort((a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0));
}

function mergeSchedulesOnFirstSync(sharedVal: unknown, localVal: unknown): unknown {
  if (!sharedVal || typeof sharedVal !== 'object') return localVal;
  if (!localVal || typeof localVal !== 'object') return sharedVal;
  const s = sharedVal as { rules?: unknown; hiddenSessionIds?: unknown };
  const l = localVal as { rules?: unknown; hiddenSessionIds?: unknown };
  const rules = mergeArrayById(s.rules ?? [], l.rules ?? []);
  const hidden = new Set<string>();
  for (const list of [s.hiddenSessionIds, l.hiddenSessionIds]) {
    if (!Array.isArray(list)) continue;
    for (const id of list) {
      if (typeof id === 'string' && id) hidden.add(id);
    }
  }
  return { rules, hiddenSessionIds: [...hidden] };
}

function mergeAgentsOnFirstSync(sharedVal: unknown, localVal: unknown): unknown {
  if (!sharedVal || typeof sharedVal !== 'object') return localVal;
  if (!localVal || typeof localVal !== 'object') return sharedVal;
  const s = sharedVal as { agents?: unknown; deletedBuiltinIds?: unknown; [k: string]: unknown };
  const l = localVal as { agents?: unknown; deletedBuiltinIds?: unknown; [k: string]: unknown };
  if (!Array.isArray(s.agents) || !Array.isArray(l.agents)) return sharedVal;
  const agents = mergeArrayById(s.agents, l.agents);
  const deletedBuiltinIds = [
    ...new Set([
      ...(Array.isArray(s.deletedBuiltinIds) ? s.deletedBuiltinIds.filter((x): x is string => typeof x === 'string') : []),
      ...(Array.isArray(l.deletedBuiltinIds) ? l.deletedBuiltinIds.filter((x): x is string => typeof x === 'string') : []),
    ]),
  ];
  return { ...l, ...s, agents, deletedBuiltinIds };
}

function mergeStringArrayUnion(a: unknown, b: unknown, limit = 500): string[] {
  const out = new Set<string>();
  for (const list of [a, b]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string' && item) out.add(item);
    }
  }
  const arr = [...out];
  return arr.length > limit ? arr.slice(-limit) : arr;
}

function mergeGlobalStateOnFirstSync(key: string, sharedVal: unknown, localVal: unknown, deletedKeys: ReadonlySet<string>): unknown {
  if (key === 'harnessDeck.hub.deletedSessions') {
    return mergeDeletedSessions(sharedVal, localVal);
  }
  if (key === 'harnessDeck.hub.sessionRegistry') {
    return mergeSessionRegistry(sharedVal, localVal, new Set(), deletedKeys);
  }
  if (key === 'harnessDeck.hub.schedules') {
    return mergeSchedulesOnFirstSync(sharedVal, localVal);
  }
  if (key === 'harnessDeck.hub.agents') {
    return mergeAgentsOnFirstSync(sharedVal, localVal);
  }
  if (key === 'harnessDeck.hub.automationSeenIds') {
    return mergeStringArrayUnion(sharedVal, localVal, 2_000);
  }
  if (key === 'harnessDeck.recentProjects') {
    return mergeRecentProjectsOnFirstSync(sharedVal, localVal);
  }
  if (key === 'harnessDeck.routingGroups') {
    return mergeArrayById(sharedVal, localVal);
  }
  if (key === 'harnessDeck.sessionChannels' || key === 'harnessDeck.systemAccountLabels') {
    return mergeRecordShallow(sharedVal, localVal);
  }
  if (key === 'harnessDeck.hiddenSystemAccounts') {
    return mergeStringArrayUnion(sharedVal, localVal, 200);
  }
  return sharedVal;
}

class FileWatcherLoop {
  private watcher: FSWatcher | undefined;
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private lastMtimeMs = 0;

  constructor(
    private readonly filePath: string,
    private readonly onTrigger: () => void,
  ) {
    try {
      this.lastMtimeMs = statSync(filePath).mtimeMs;
    } catch {
      this.lastMtimeMs = 0;
    }
    this.start();
  }

  private schedule(): void {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined;
      this.onTrigger();
    }, WATCH_DEBOUNCE_MS);
    this.reloadTimer.unref?.();
  }

  private start(): void {
    const dir = dirname(this.filePath);
    const targetName = basename(this.filePath);
    try {
      mkdirSync(dir, { recursive: true });
      this.watcher = watch(dir, (_eventType, filename) => {
        if (filename && filename !== targetName) return;
        this.schedule();
      });
      this.watcher.on('error', () => {
        // 忽略目录被删或文件系统不支持 watch 的异步错误
      });
    } catch {
      // 某些文件系统不支持 fs.watch 时静默降级
    }

    if (isWslDrvFsPath(this.filePath)) {
      this.pollTimer = setInterval(() => {
        void stat(this.filePath)
          .then((st) => {
            if (st.mtimeMs !== this.lastMtimeMs) {
              this.lastMtimeMs = st.mtimeMs;
              this.onTrigger();
            }
          })
          .catch(() => undefined);
      }, WSL_POLL_INTERVAL_MS);
      this.pollTimer.unref?.();
    }
  }

  noteWritten(): void {
    try {
      this.lastMtimeMs = statSync(this.filePath).mtimeMs;
    } catch {
      // ignore
    }
  }

  dispose(): void {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.watcher?.close();
    this.watcher = undefined;
  }
}

export interface SyncedKeyValueStoreOptions {
  readonly localStore: KeyValueStore;
  readonly sharedDir: string;
  readonly syncedKeys?: ReadonlySet<string>;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
}

interface PendingKvWrite {
  readonly value?: unknown;
  readonly deleted?: true;
  readonly updatedAt: number;
  readonly removedSessionKeys?: ReadonlySet<string>;
}

/**
 * 跨进程实时同步的 `KeyValueStore` 包装层：
 * - 白名单内键通过 `<sharedDir>/global-state-sync.json` 跨端实时同步并回写本地缓存；
 * - 白名单外键 100% 透传给底层 `localStore`；
 * - 支持 `sessionRegistry` 差异感知合并与 `deletedSessions` 并集合并，避免双端同时创建/删除会话丢数据。
 */
export class SyncedKeyValueStore implements KeyValueStore {
  readonly filePath: string;
  private readonly syncedKeys: ReadonlySet<string>;
  private readonly sourceId = `${process.pid}-${randomBytes(4).toString('hex')}`;
  private readonly nowFn: () => number;
  private readonly log?: (line: string) => void;
  private readonly cache = new Map<string, SharedSyncRecord>();
  private readonly externalListeners = new Set<(changedKeys?: ReadonlySet<string>) => void>();
  private readonly pendingWrites = new Map<string, PendingKvWrite>();
  private lastKnownSessionKeys = new Set<string>();
  private lastWrittenRaw = '';
  private lastLogicalTs = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private inboundChain: Promise<void> = Promise.resolve();
  private readonly pendingInboundKeys = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingFlushPromise: Promise<void> | undefined;
  private pendingFlushResolve: (() => void) | undefined;
  private pendingFlushReject: ((err: unknown) => void) | undefined;
  private watcher: FileWatcherLoop | undefined;
  private unsubscribeLocalExternal: (() => void) | undefined;
  private disposed = false;

  constructor(private readonly options: SyncedKeyValueStoreOptions) {
    this.filePath = join(options.sharedDir, 'global-state-sync.json');
    this.syncedKeys = options.syncedKeys ?? SYNCED_GLOBAL_STATE_KEY_SET;
    this.nowFn = options.now ?? Date.now;
    this.log = options.log;

    this.bootstrapSync();

    this.unsubscribeLocalExternal = options.localStore.onDidExternalChange?.(() => {
      if (this.disposed) return;
      for (const listener of this.externalListeners) listener(undefined);
    });
    this.watcher = new FileWatcherLoop(this.filePath, () => {
      void this.reloadFromDisk();
    });
  }

  private nextTimestamp(): number {
    const now = this.nowFn();
    this.lastLogicalTs = now > this.lastLogicalTs ? now : this.lastLogicalTs + 1;
    return this.lastLogicalTs;
  }

  private bootstrapSync(): void {
    const { raw, envelope } = readEnvelopeSync(this.filePath);
    this.lastWrittenRaw = raw;
    for (const [k, rec] of Object.entries(envelope.entries)) {
      if (!this.syncedKeys.has(k)) continue;
      this.cache.set(k, rec);
      if (rec.updatedAt > this.lastLogicalTs) this.lastLogicalTs = rec.updatedAt;
    }

    const alreadyInitialized = this.options.localStore.get<boolean>(GLOBAL_STATE_INIT_MARKER_KEY) === true;
    const deletedShared = this.cache.get('harnessDeck.hub.deletedSessions')?.value;
    const deletedLocal = this.options.localStore.get<unknown>('harnessDeck.hub.deletedSessions');
    const mergedDeletedSet = new Set<string>(mergeDeletedSessions(deletedShared, deletedLocal));

    let hasSeedWrites = false;
    for (const key of this.syncedKeys) {
      const localVal = this.options.localStore.get<unknown>(key);
      const sharedRec = this.cache.get(key);

      if (!sharedRec) {
        if (localVal !== undefined) {
          const ts = this.nextTimestamp();
          const rec: SharedSyncRecord = { value: localVal, updatedAt: ts, source: this.sourceId };
          this.cache.set(key, rec);
          this.pendingWrites.set(key, { value: localVal, updatedAt: ts });
          hasSeedWrites = true;
        }
        continue;
      }

      if (sharedRec.deleted) {
        if (localVal !== undefined) {
          void this.options.localStore.update(key, undefined).catch(() => undefined);
        }
        continue;
      }

      if (!alreadyInitialized && localVal !== undefined) {
        const mergedVal = mergeGlobalStateOnFirstSync(key, sharedRec.value, localVal, mergedDeletedSet);
        if (!stableJsonEqual(mergedVal, sharedRec.value)) {
          const ts = this.nextTimestamp();
          const rec: SharedSyncRecord = { value: mergedVal, updatedAt: ts, source: this.sourceId };
          this.cache.set(key, rec);
          this.pendingWrites.set(key, { value: mergedVal, updatedAt: ts });
          hasSeedWrites = true;
        }
        if (!stableJsonEqual(mergedVal, localVal)) {
          void this.options.localStore.update(key, mergedVal).catch(() => undefined);
        }
      } else if (!stableJsonEqual(sharedRec.value, localVal)) {
        void this.options.localStore.update(key, sharedRec.value).catch(() => undefined);
      }
    }

    this.refreshKnownSessionKeys();
    if (!alreadyInitialized) {
      void this.options.localStore.update(GLOBAL_STATE_INIT_MARKER_KEY, true).catch(() => undefined);
    }
    if (hasSeedWrites) {
      void this.scheduleFlush().catch(() => undefined);
    }
  }

  private refreshKnownSessionKeys(): void {
    const next = new Set<string>();
    const raw = this.get<unknown>('harnessDeck.hub.sessionRegistry');
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const k = sessionKeyOf(item);
        if (k) next.add(k);
      }
    }
    this.lastKnownSessionKeys = next;
  }

  get<T>(key: string): T | undefined {
    if (!this.syncedKeys.has(key)) {
      return this.options.localStore.get<T>(key);
    }
    const rec = this.cache.get(key);
    if (!rec) return this.options.localStore.get<T>(key);
    if (rec.deleted) return undefined;
    return rec.value as T | undefined;
  }

  update(key: string, value: unknown): Promise<void> {
    if (!this.syncedKeys.has(key)) {
      return this.options.localStore.update(key, value);
    }
    const ts = this.nextTimestamp();
    let removedSessionKeys: Set<string> | undefined;
    if (key === 'harnessDeck.hub.sessionRegistry') {
      const nextKeys = new Set<string>();
      if (Array.isArray(value)) {
        for (const item of value) {
          const k = sessionKeyOf(item);
          if (k) nextKeys.add(k);
        }
      }
      const prevPending = this.pendingWrites.get(key)?.removedSessionKeys;
      removedSessionKeys = new Set<string>(prevPending ?? []);
      for (const k of this.lastKnownSessionKeys) {
        if (!nextKeys.has(k)) removedSessionKeys.add(k);
      }
      for (const k of nextKeys) {
        removedSessionKeys.delete(k);
      }
      this.lastKnownSessionKeys = nextKeys;
    }

    if (value === undefined) {
      this.cache.set(key, { deleted: true, updatedAt: ts, source: this.sourceId });
      this.pendingWrites.set(key, { deleted: true, updatedAt: ts });
    } else {
      this.cache.set(key, { value, updatedAt: ts, source: this.sourceId });
      this.pendingWrites.set(key, {
        value,
        updatedAt: ts,
        ...(removedSessionKeys && removedSessionKeys.size > 0 ? { removedSessionKeys } : {}),
      });
    }

    const localPromise = this.options.localStore.update(key, value).catch(() => undefined);
    const syncPromise = this.scheduleFlush();
    return Promise.all([localPromise, syncPromise]).then(() => undefined);
  }

  onDidExternalChange(listener: (changedKeys?: ReadonlySet<string>) => void): () => void {
    this.externalListeners.add(listener);
    return () => this.externalListeners.delete(listener);
  }

  private scheduleFlush(): Promise<void> {
    if (!this.pendingFlushPromise) {
      this.pendingFlushPromise = new Promise<void>((resolveFlush, rejectFlush) => {
        this.pendingFlushResolve = resolveFlush;
        this.pendingFlushReject = rejectFlush;
      });
    }
    const shared = this.pendingFlushPromise;
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.runFlush();
      }, FLUSH_DEBOUNCE_MS);
      this.flushTimer.unref?.();
    }
    return shared;
  }

  private runFlush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    const resolvePending = this.pendingFlushResolve;
    const rejectPending = this.pendingFlushReject;
    this.pendingFlushPromise = undefined;
    this.pendingFlushResolve = undefined;
    this.pendingFlushReject = undefined;

    if (this.pendingWrites.size === 0) {
      resolvePending?.();
      return;
    }

    const batch = new Map(this.pendingWrites);
    this.pendingWrites.clear();

    const task = this.writeChain.then(async () => {
      await withFileLock(this.filePath, async () => {
        const { envelope } = await readEnvelopeAsync(this.filePath);
        const nextEntries: Record<string, SharedSyncRecord> = { ...envelope.entries };

        // 先合并 deletedSessions，供 sessionRegistry 过滤
        const deletedWrite = batch.get('harnessDeck.hub.deletedSessions');
        const diskDeleted = nextEntries['harnessDeck.hub.deletedSessions']?.value;
        const effectiveDeleted = new Set<string>(
          mergeDeletedSessions(diskDeleted, deletedWrite?.deleted ? undefined : deletedWrite?.value),
        );

        for (const [key, write] of batch) {
          const existing = nextEntries[key];
          if (existing && existing.updatedAt > write.updatedAt && key !== 'harnessDeck.hub.sessionRegistry' && key !== 'harnessDeck.hub.deletedSessions') {
            continue;
          }
          if (write.deleted) {
            nextEntries[key] = { deleted: true, updatedAt: write.updatedAt, source: this.sourceId };
            continue;
          }
          let nextValue = write.value;
          if (key === 'harnessDeck.hub.deletedSessions') {
            nextValue = [...effectiveDeleted];
          } else if (key === 'harnessDeck.hub.sessionRegistry') {
            nextValue = mergeSessionRegistry(
              existing?.value,
              write.value,
              write.removedSessionKeys ?? new Set(),
              effectiveDeleted,
            );
          } else if (key === 'harnessDeck.hub.automationSeenIds') {
            nextValue = mergeStringArrayUnion(existing?.value, write.value, 2_000);
          }
          const mergedRecord: SharedSyncRecord = {
            value: nextValue,
            updatedAt: Math.max(write.updatedAt, existing?.updatedAt ?? 0),
            source: this.sourceId,
          };
          nextEntries[key] = mergedRecord;
          // 若期间无新本地写入覆盖此键，则把磁盘合并后的完整值同步回内存缓存
          if (!this.pendingWrites.has(key)) {
            this.cache.set(key, mergedRecord);
            if (key === 'harnessDeck.hub.sessionRegistry') {
              this.refreshKnownSessionKeys();
            }
          }
        }

        const serialized = `${JSON.stringify({ version: SYNC_ENVELOPE_VERSION, entries: nextEntries })}\n`;
        await atomicWriteFileWithRetry(this.filePath, serialized);
        this.lastWrittenRaw = serialized;
        this.watcher?.noteWritten();
      });
    });

    this.writeChain = task.catch((err) => {
      this.log?.(`LocalSync global-state write failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    task.then(
      () => resolvePending?.(),
      (err) => rejectPending?.(err),
    );
  }

  async flush(): Promise<void> {
    if (this.pendingWrites.size > 0) {
      const p = this.pendingFlushPromise ?? new Promise<void>((res, rej) => {
        this.pendingFlushResolve = res;
        this.pendingFlushReject = rej;
      });
      this.pendingFlushPromise = p;
      this.runFlush();
      await Promise.all([p, this.inboundChain]);
      return;
    }
    await Promise.all([this.writeChain, this.inboundChain]);
  }

  /** 从磁盘重载共享全局状态，将其他进程的变更增量应用到内存与本地存储并触发通知。 */
  async reloadFromDisk(): Promise<ReadonlySet<string>> {
    if (this.disposed) return new Set();
    await this.writeChain;
    if (this.disposed) return new Set();

    const { raw, envelope } = await readEnvelopeAsync(this.filePath);
    if (!raw || raw === this.lastWrittenRaw) return new Set();
    this.lastWrittenRaw = raw;

    const changed = new Set<string>();
    for (const [key, rec] of Object.entries(envelope.entries)) {
      if (!this.syncedKeys.has(key)) continue;
      if (this.pendingWrites.has(key)) continue;
      if (rec.source === this.sourceId) continue;

      const current = this.cache.get(key);
      if (current && rec.updatedAt <= current.updatedAt && stableJsonEqual(current.value, rec.value) && current.deleted === rec.deleted) {
        continue;
      }
      if (current && rec.updatedAt < current.updatedAt) {
        continue;
      }

      if (rec.updatedAt > this.lastLogicalTs) this.lastLogicalTs = rec.updatedAt;
      const changedVal =
        !current || current.deleted !== rec.deleted || !stableJsonEqual(current.value, rec.value);
      this.cache.set(key, rec);
      if (changedVal) {
        changed.add(key);
        void this.options.localStore.update(key, rec.deleted ? undefined : rec.value).catch(() => undefined);
      }
    }

    if (changed.has('harnessDeck.hub.sessionRegistry')) {
      this.refreshKnownSessionKeys();
    }

    if (changed.size > 0 && !this.disposed) {
      for (const listener of this.externalListeners) {
        try {
          listener(changed);
        } catch {
          // ignore listener errors
        }
      }
    }
    return changed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeLocalExternal?.();
    this.unsubscribeLocalExternal = undefined;
    if (this.pendingWrites.size > 0) {
      this.runFlush();
    } else if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.watcher?.dispose();
    this.watcher = undefined;
    this.externalListeners.clear();
  }
}

export interface SyncedSettingsAdapter {
  readonly store: SettingsStore;
  /** 读取本端显式配置过的全局值（未配置/保持默认时返回 `undefined`），用于冷启动防默认值覆盖。 */
  readonly getExplicit: (key: string) => unknown;
  /** 将其他端同步过来的值写入本端配置存储（不触发向外回环发布）。 */
  readonly applyExternal: (key: string, value: unknown) => Promise<void>;
  /** 仅标记首次同步已完成的本地存储（可选，默认由内存+共享状态判定）。 */
  readonly localState?: KeyValueStore;
}

export interface SyncedSettingsStoreOptions {
  readonly adapter: SyncedSettingsAdapter;
  readonly sharedDir: string;
  readonly syncedKeys?: readonly string[];
  readonly log?: (line: string) => void;
  readonly now?: () => number;
}

/**
 * 跨进程实时同步的 `SettingsStore` 包装层：
 * - 双向同步所有全局 `harnessDeck.*` 配置到 `<sharedDir>/settings-sync.json`；
 * - 兼顾 VS Code 原生 `settings.json` 与桌面端/JetBrains `FileSettingsStore`；
 * - 首次启动按 id/path 无损合并 `providers`/`accounts`/`mcpServers`/`backends`/`projects`/`backendChannels`，
 *   后续变更 80ms 内实时跨端热生效，内置回环抑制避免死循环。
 */
export class SyncedSettingsStore implements SettingsStore {
  readonly filePath: string;
  private readonly syncedKeyList: readonly string[];
  private readonly syncedKeySet: ReadonlySet<string>;
  private readonly sourceId = `${process.pid}-${randomBytes(4).toString('hex')}`;
  private readonly nowFn: () => number;
  private readonly log?: (line: string) => void;
  private readonly cache = new Map<string, SharedSyncRecord>();
  private readonly pendingWrites = new Map<string, { readonly value?: unknown; readonly deleted?: true; readonly updatedAt: number }>();
  /** 按「键 + 期望回声值」记录最近一次由同步器触发的本地写入，避免因静默写入或无变化更新导致计数永久泄漏。 */
  private readonly suppressedOutbound = new Map<string, { readonly value: unknown }>();
  private readonly listeners = new Set<(changedKeys: ReadonlySet<string>) => void>();
  private lastWrittenRaw = '';
  private lastLogicalTs = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private inboundChain: Promise<void> = Promise.resolve();
  private readonly pendingInboundKeys = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingFlushPromise: Promise<void> | undefined;
  private pendingFlushResolve: (() => void) | undefined;
  private pendingFlushReject: ((err: unknown) => void) | undefined;
  private watcher: FileWatcherLoop | undefined;
  private unsubscribeUnderlying: (() => void) | undefined;
  private disposed = false;

  constructor(private readonly options: SyncedSettingsStoreOptions) {
    this.filePath = join(options.sharedDir, 'settings-sync.json');
    this.syncedKeyList = options.syncedKeys ?? SYNCED_SETTING_KEYS;
    this.syncedKeySet = new Set(this.syncedKeyList);
    this.nowFn = options.now ?? Date.now;
    this.log = options.log;

    this.bootstrapSync();

    this.unsubscribeUnderlying = options.adapter.store.onDidChange((changedKeys) => {
      if (this.disposed) return;
      for (const key of this.expandMatchedSyncedKeys(changedKeys)) {
        const nextVal = this.options.adapter.getExplicit(key);
        const prev = this.cache.get(key);
        const prevVal = prev && !prev.deleted ? prev.value : undefined;
        const expected = this.suppressedOutbound.get(key);
        if (expected !== undefined) {
          if (stableJsonEqual(expected.value, nextVal)) {
            this.suppressedOutbound.delete(key);
            continue;
          }
          if (stableJsonEqual(prevVal, nextVal)) {
            // 当前键实际值未变（如通配符事件由其他键触发且本键写入尚未完成），保留抑制记录且不外发
            continue;
          }
          // 本地值已真实变更为其他值（说明前次静默写入或无变化更新未触发事件），立即淘汰陈旧抑制记录并正常外发
          this.suppressedOutbound.delete(key);
        }
        if (nextVal === undefined) {
          if (prev && !prev.deleted) {
            void this.queueOutbound(key, undefined).catch(() => undefined);
          }
        } else if (!prev || prev.deleted || !stableJsonEqual(prev.value, nextVal)) {
          void this.queueOutbound(key, nextVal).catch(() => undefined);
        }
      }
      this.emit(changedKeys);
    });

    this.watcher = new FileWatcherLoop(this.filePath, () => {
      void this.reloadFromDisk();
    });
  }

  private nextTimestamp(): number {
    const now = this.nowFn();
    this.lastLogicalTs = now > this.lastLogicalTs ? now : this.lastLogicalTs + 1;
    return this.lastLogicalTs;
  }

  private expandMatchedSyncedKeys(changedKeys: ReadonlySet<string>): string[] {
    if (changedKeys.has('*')) return [...this.syncedKeyList];
    const matched: string[] = [];
    for (const syncedKey of this.syncedKeyList) {
      if (changedKeys.has(syncedKey)) {
        matched.push(syncedKey);
        continue;
      }
      for (const changed of changedKeys) {
        if (syncedKey.startsWith(`${changed}.`) || changed.startsWith(`${syncedKey}.`)) {
          matched.push(syncedKey);
          break;
        }
      }
    }
    return matched;
  }

  private bootstrapSync(): void {
    const { raw, envelope } = readEnvelopeSync(this.filePath);
    this.lastWrittenRaw = raw;
    for (const [k, rec] of Object.entries(envelope.entries)) {
      if (!this.syncedKeySet.has(k)) continue;
      this.cache.set(k, rec);
      if (rec.updatedAt > this.lastLogicalTs) this.lastLogicalTs = rec.updatedAt;
    }

    const localState = this.options.adapter.localState;
    const alreadyInitialized = localState?.get<boolean>(SETTINGS_INIT_MARKER_KEY) === true;

    let hasSeedWrites = false;
    const inboundToApply: Array<{ key: string; value: unknown }> = [];

    for (const key of this.syncedKeyList) {
      const localVal = this.options.adapter.getExplicit(key);
      const sharedRec = this.cache.get(key);

      if (!sharedRec) {
        if (localVal !== undefined) {
          const ts = this.nextTimestamp();
          const rec: SharedSyncRecord = { value: localVal, updatedAt: ts, source: this.sourceId };
          this.cache.set(key, rec);
          this.pendingWrites.set(key, { value: localVal, updatedAt: ts });
          hasSeedWrites = true;
        }
        continue;
      }

      if (sharedRec.deleted) {
        if (localVal !== undefined && alreadyInitialized) {
          inboundToApply.push({ key, value: undefined });
        }
        continue;
      }

      if (!alreadyInitialized && localVal !== undefined) {
        const mergedVal = mergeSettingOnFirstSync(key, sharedRec.value, localVal);
        if (!stableJsonEqual(mergedVal, sharedRec.value)) {
          const ts = this.nextTimestamp();
          const rec: SharedSyncRecord = { value: mergedVal, updatedAt: ts, source: this.sourceId };
          this.cache.set(key, rec);
          this.pendingWrites.set(key, { value: mergedVal, updatedAt: ts });
          hasSeedWrites = true;
        }
        if (!stableJsonEqual(mergedVal, localVal)) {
          inboundToApply.push({ key, value: mergedVal });
        }
      } else if (!stableJsonEqual(sharedRec.value, localVal)) {
        inboundToApply.push({ key, value: sharedRec.value });
      }
    }

    if (!alreadyInitialized && localState) {
      void localState.update(SETTINGS_INIT_MARKER_KEY, true).catch(() => undefined);
    }

    if (inboundToApply.length > 0) {
      for (const item of inboundToApply) {
        this.pendingInboundKeys.add(item.key);
      }
      void this.enqueueInbound(inboundToApply, false).catch(() => undefined);
    }
    if (hasSeedWrites) {
      void this.scheduleFlush().catch(() => undefined);
    }
  }

  private enqueueInbound(
    items: readonly { readonly key: string; readonly value: unknown }[],
    emitChange: boolean,
  ): Promise<void> {
    const task = this.inboundChain.then(() => this.applyInboundBatch(items, emitChange));
    this.inboundChain = task.catch(() => undefined);
    return task;
  }

  private async applyInboundBatch(
    items: readonly { readonly key: string; readonly value: unknown }[],
    emitChange: boolean,
  ): Promise<void> {
    const appliedKeys = new Set<string>();
    for (const { key, value } of items) {
      if (this.disposed) return;
      const token = { value };
      this.suppressedOutbound.set(key, token);
      try {
        await this.options.adapter.applyExternal(key, value);
        appliedKeys.add(key);
      } catch (err) {
        if (this.suppressedOutbound.get(key) === token) {
          this.suppressedOutbound.delete(key);
        }
        this.log?.(`LocalSync apply setting "${key}" failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.pendingInboundKeys.delete(key);
      }
    }
    if (emitChange && appliedKeys.size > 0 && !this.disposed) {
      this.emit(appliedKeys);
    }
  }

  private queueOutbound(key: string, value: unknown): Promise<void> {
    const ts = this.nextTimestamp();
    if (value === undefined) {
      this.cache.set(key, { deleted: true, updatedAt: ts, source: this.sourceId });
      this.pendingWrites.set(key, { deleted: true, updatedAt: ts });
    } else {
      this.cache.set(key, { value, updatedAt: ts, source: this.sourceId });
      this.pendingWrites.set(key, { value, updatedAt: ts });
    }
    return this.scheduleFlush();
  }

  get<T>(key: string, defaultValue: T): T {
    if (this.syncedKeySet.has(key)) {
      const cached = this.cache.get(key);
      if (this.pendingInboundKeys.has(key) && cached) {
        return cached.deleted || cached.value === undefined ? defaultValue : (cached.value as T);
      }
      const explicitLocal = this.options.adapter.getExplicit(key);
      if (explicitLocal === undefined) {
        if (cached && !cached.deleted && cached.value !== undefined) {
          return cached.value as T;
        }
      }
    }
    return this.options.adapter.store.get<T>(key, defaultValue);
  }

  async update(key: string, value: unknown): Promise<void> {
    if (this.syncedKeySet.has(key)) {
      // 按「键 + 期望值」一次性抑制底层 onDidChange 回声，直接精确写入本次更新
      const token = { value };
      this.suppressedOutbound.set(key, token);
      try {
        await this.options.adapter.store.update(key, value);
      } catch (error) {
        if (this.suppressedOutbound.get(key) === token) {
          this.suppressedOutbound.delete(key);
        }
        throw error;
      }
      await this.queueOutbound(key, value);
      return;
    }
    await this.options.adapter.store.update(key, value);
  }

  getHttpProxy(): string | undefined {
    return this.options.adapter.store.getHttpProxy();
  }

  onDidChange(listener: (changedKeys: ReadonlySet<string>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(changedKeys: ReadonlySet<string>): void {
    if (changedKeys.size === 0) return;
    for (const listener of this.listeners) {
      try {
        listener(changedKeys);
      } catch {
        // ignore listener errors
      }
    }
  }

  private scheduleFlush(): Promise<void> {
    if (!this.pendingFlushPromise) {
      this.pendingFlushPromise = new Promise<void>((resolveFlush, rejectFlush) => {
        this.pendingFlushResolve = resolveFlush;
        this.pendingFlushReject = rejectFlush;
      });
    }
    const shared = this.pendingFlushPromise;
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.runFlush();
      }, FLUSH_DEBOUNCE_MS);
      this.flushTimer.unref?.();
    }
    return shared;
  }

  private runFlush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    const resolvePending = this.pendingFlushResolve;
    const rejectPending = this.pendingFlushReject;
    this.pendingFlushPromise = undefined;
    this.pendingFlushResolve = undefined;
    this.pendingFlushReject = undefined;

    if (this.pendingWrites.size === 0) {
      resolvePending?.();
      return;
    }

    const batch = new Map(this.pendingWrites);
    this.pendingWrites.clear();

    const task = this.writeChain.then(async () => {
      await withFileLock(this.filePath, async () => {
        const { envelope } = await readEnvelopeAsync(this.filePath);
        const nextEntries: Record<string, SharedSyncRecord> = { ...envelope.entries };
        for (const [key, write] of batch) {
          const existing = nextEntries[key];
          if (existing && existing.updatedAt > write.updatedAt) continue;
          nextEntries[key] = write.deleted
            ? { deleted: true, updatedAt: write.updatedAt, source: this.sourceId }
            : { value: write.value, updatedAt: write.updatedAt, source: this.sourceId };
        }
        const serialized = `${JSON.stringify({ version: SYNC_ENVELOPE_VERSION, entries: nextEntries }, null, 2)}\n`;
        await atomicWriteFileWithRetry(this.filePath, serialized);
        this.lastWrittenRaw = serialized;
        this.watcher?.noteWritten();
      });
    });

    this.writeChain = task.catch((err) => {
      this.log?.(`LocalSync settings write failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    task.then(
      () => resolvePending?.(),
      (err) => rejectPending?.(err),
    );
  }

  async flush(): Promise<void> {
    if (this.pendingWrites.size > 0) {
      const p = this.pendingFlushPromise ?? new Promise<void>((res, rej) => {
        this.pendingFlushResolve = res;
        this.pendingFlushReject = rej;
      });
      this.pendingFlushPromise = p;
      this.runFlush();
      await Promise.all([p, this.inboundChain]);
      return;
    }
    await Promise.all([this.writeChain, this.inboundChain]);
  }

  /** 从磁盘重载共享配置，仅把来自其他进程的较新变更应用到本地并通知监听器。 */
  async reloadFromDisk(): Promise<ReadonlySet<string>> {
    if (this.disposed) return new Set();
    await this.writeChain;
    if (this.disposed) return new Set();

    const { raw, envelope } = await readEnvelopeAsync(this.filePath);
    if (!raw || raw === this.lastWrittenRaw) return new Set();
    this.lastWrittenRaw = raw;

    const inbound: Array<{ key: string; value: unknown }> = [];
    for (const [key, rec] of Object.entries(envelope.entries)) {
      if (!this.syncedKeySet.has(key)) continue;
      if (this.pendingWrites.has(key)) continue;
      if (rec.source === this.sourceId) continue;

      const current = this.cache.get(key);
      if (current && rec.updatedAt < current.updatedAt) continue;
      if (current && rec.updatedAt === current.updatedAt && current.deleted === rec.deleted && stableJsonEqual(current.value, rec.value)) {
        continue;
      }
      if (rec.updatedAt > this.lastLogicalTs) this.lastLogicalTs = rec.updatedAt;
      const changedVal =
        !current || current.deleted !== rec.deleted || !stableJsonEqual(current.value, rec.value);
      this.cache.set(key, rec);
      if (changedVal) {
        this.suppressedOutbound.delete(key);
        inbound.push({ key, value: rec.deleted ? undefined : rec.value });
      }
    }

    if (inbound.length > 0 && !this.disposed) {
      for (const item of inbound) {
        this.pendingInboundKeys.add(item.key);
      }
      await this.enqueueInbound(inbound, true);
    }
    return new Set(inbound.map((item) => item.key));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeUnderlying?.();
    this.unsubscribeUnderlying = undefined;
    if (this.pendingWrites.size > 0) {
      this.runFlush();
    } else if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.watcher?.dispose();
    this.watcher = undefined;
    this.listeners.clear();
  }
}

export interface ScheduleRunClaim {
  readonly release: () => Promise<void>;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(
      error && typeof error === 'object' && 'code' in error && (error as NodeJS.ErrnoException).code === 'EPERM',
    );
  }
}

const DEFAULT_SCHEDULE_CLAIM_RETENTION_MS = 24 * 60 * 60 * 1_000;

export interface ClaimScheduleExecutionOptions {
  /** 仅清理早于该保留窗口的历史槽位锁文件（默认 24 小时），防止滞后进程重复抢占近期旧槽位。 */
  readonly retentionMs?: number;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

/**
 * 定时规则跨进程单次执行抢占锁（防 VS Code 与桌面端同时在线时重复触发同一计划槽位的定时任务）：
 * - 按 `${safeRuleId}.${safeSlotKey}.lock` 原子 `open('wx')` 抢占，同一计划槽位在内核级保证全局最多仅一个进程成功，
 *   彻底避免多进程并发 `unlink` 旧锁引发的 TOCTOU 竞态；
 * - 遇到 `EEXIST` 以外的文件系统错误（如 `EACCES`/`EROFS`）时记日志并降级放行，不阻塞定时任务执行；
 * - 抢占成功后仅清理远早于保留窗口的过期锁文件，保留近期旧槽位以防滞后进程重跑。
 */
export async function claimScheduleExecution(
  sharedDir: string,
  ruleId: string,
  slotKey: string,
  options?: ClaimScheduleExecutionOptions,
): Promise<ScheduleRunClaim | undefined> {
  const claimsDir = join(sharedDir, 'schedule-claims');
  const safeId = ruleId.replace(/[^a-zA-Z0-9._-]+/gu, '_').slice(0, 64) || 'rule';
  const safeSlot = slotKey.replace(/[^a-zA-Z0-9._-]+/gu, '_').slice(0, 32) || 'slot';
  const claimPath = join(claimsDir, `${safeId}.${safeSlot}.lock`);
  const nowFn = options?.now ?? Date.now;
  const retentionMs = Math.max(0, options?.retentionMs ?? DEFAULT_SCHEDULE_CLAIM_RETENTION_MS);

  try {
    await mkdir(claimsDir, { recursive: true });
  } catch (error) {
    options?.log?.(
      `LocalSync schedule claim dir degraded (${claimsDir}): ${error instanceof Error ? error.message : String(error)}`,
    );
    return {
      release: async () => undefined,
    };
  }

  try {
    const handle = await open(claimPath, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, slotKey, claimedAt: nowFn() }), 'utf8');
    } catch (writeErr) {
      options?.log?.(
        `LocalSync schedule claim metadata write failed (${claimPath}): ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
      );
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EEXIST') {
      return undefined;
    }
    options?.log?.(
      `LocalSync schedule claim degraded (${claimPath}): ${error instanceof Error ? error.message : String(error)}`,
    );
    return {
      release: async () => undefined,
    };
  }

  // 仅清理远早于保留窗口的历史槽位锁文件，避免删掉近期槽位导致滞后进程重新抢占
  const cleanupPromise = readdir(claimsDir)
    .then(async (files) => {
      const prefix = `${safeId}.`;
      const keepName = `${safeId}.${safeSlot}.lock`;
      const cutoff = nowFn() - retentionMs;
      for (const name of files) {
        if (!name.startsWith(prefix) || !name.endsWith('.lock') || name === keepName) continue;
        const fullPath = join(claimsDir, name);
        const st = await stat(fullPath).catch(() => undefined);
        if (st && st.mtimeMs <= cutoff) {
          await unlink(fullPath).catch(() => undefined);
        }
      }
    })
    .catch(() => undefined);

  return {
    release: async () => {
      await cleanupPromise;
      try {
        await atomicWriteFileWithRetry(
          claimPath,
          JSON.stringify({ pid: 0, slotKey, completedAt: nowFn() }),
        );
      } catch {
        // ignore
      }
    },
  };
}

export function fileExistsSyncSafe(filePath: string): boolean {
  try {
    return existsSync(filePath);
  } catch {
    return false;
  }
}
