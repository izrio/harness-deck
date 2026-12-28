/**
 * Hub-First 数据库持久化引擎（SQLite WAL 优先，兼容 Node 20 自动降级原子 JSON 文件）：
 * - 在 Docker (`node:22-alpine`) 及 Node >= 22.5 宿主上使用原生 `node:sqlite` (`DatabaseSync` + WAL 模式)，零 C++ 编译依赖；
 * - 统一持久化：圈子元数据、频道、成员 AI 名片、跨仓路由表、云端 Bot 与 BYO-Docker Token 哈希、
 *   消息/Thread/任务交付证明包、结构化错题本 LESSONS、成对 Eval 样本、离线待办队列与告警忽略台账。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type {
  CircleBotRunRecord,
  CircleBotRunTriggerKind,
  CircleBotView,
  CircleChannelView,
  CircleEvalSample,
  CircleHardeningKind,
  CircleInboxItem,
  CircleLessonView,
  CircleLinkedMr,
  CircleMemberOnlineStatus,
  CircleMemberView,
  CircleMessageView,
  CirclePromotionCardPayload,
  CircleRadarAlertPayload,
  CircleRepoRoute,
  CircleRetroReportPayload,
  CircleServerSettingsView,
  CircleSharedMcpServer,
  CircleSharedSkill,
  CircleTaskStage,
  CircleTaskStatus,
  CircleTaskView,
  CircleThreadReply,
  CircleTrustLevel,
  CircleVerificationProof,
} from '@harness-deck/shared';
import {
  buildReplayVerification,
  extractLessonsFromGitlabReviews,
  formatDateKey,
  ingestLessonOccurrence,
  queryRelevantLessons,
  renderLessonsMarkdown,
  runConstraintGc,
  type CandidateLessonInput,
  type GitlabReviewNoteInput,
} from './evolution.ts';
import {
  isSensitiveKey,
  redactSharedMcpServer,
  type CircleBotRunEnvelope,
  type StoredSharedMcpServer,
} from './botExecutor.ts';
import { analyzeCrossRepoMrImpact, parseGitlabWebhook, resolveRouteOwners } from './gitlab.ts';
import { computeNextRunAt } from './cron.ts';
import { createDefaultBots, createDefaultChannels } from './templates.ts';

export interface CircleHubSnapshot {
  readonly circleId: string;
  readonly circleName: string;
  readonly inviteCode: string;
  readonly serverSettings: CircleServerSettingsView;
  readonly channels: readonly CircleChannelView[];
  readonly members: readonly CircleMemberView[];
  readonly repoRoutes: readonly CircleRepoRoute[];
  readonly bots: readonly CircleBotView[];
  readonly sharedSkills: readonly CircleSharedSkill[];
  readonly sharedMcpServers: readonly CircleSharedMcpServer[];
  readonly messages: readonly CircleMessageView[];
  readonly lessons: readonly CircleLessonView[];
  readonly evalSamples: readonly CircleEvalSample[];
  readonly inbox: readonly CircleInboxItem[];
  readonly updatedAt: number;
}

interface BotTokenRecord {
  readonly botId: string;
  readonly handle: string;
  readonly tokenHash: string;
  readonly tokenPrefix: string;
  readonly createdAt: number;
}

interface OfflineTaskRecord {
  readonly id: string;
  readonly targetHandle: string;
  readonly taskId: string;
  readonly messageId: string;
  readonly channelId: string;
  readonly createdAt: number;
}

interface IgnoredAlertRecord {
  readonly fingerprint: string;
  readonly ignoredUntil: number;
}

export interface PersistedHubData {
  readonly circleId: string;
  readonly circleName: string;
  readonly inviteCode: string;
  readonly maxHops: number;
  readonly gitlabBaseUrl?: string;
  readonly gitlabToken?: string;
  readonly gitlabWebhookSecret?: string;
  readonly channels: readonly CircleChannelView[];
  readonly members: readonly CircleMemberView[];
  readonly repoRoutes: readonly CircleRepoRoute[];
  readonly bots: readonly CircleBotView[];
  readonly botTokens: readonly BotTokenRecord[];
  readonly sharedSkills?: readonly CircleSharedSkill[];
  readonly sharedMcpServers?: readonly StoredSharedMcpServer[];
  readonly messages: readonly CircleMessageView[];
  readonly lessons: readonly CircleLessonView[];
  readonly evalSamples: readonly CircleEvalSample[];
  readonly offlineQueue: readonly OfflineTaskRecord[];
  readonly ignoredAlerts: readonly IgnoredAlertRecord[];
  /** 按成员 handle -> 频道 id -> 已读时间戳（毫秒）持久化的频道已读游标。 */
  readonly channelReadCursors?: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CircleStorePersistenceAdapter {
  readonly engine: 'sqlite-wal' | 'json-wal';
  readonly load: () => PersistedHubData | undefined;
  readonly save: (data: PersistedHubData) => void;
}

interface SqliteStatementLike {
  run: (...params: unknown[]) => unknown;
  get: (...params: unknown[]) => Record<string, unknown> | undefined;
  all: (...params: unknown[]) => Record<string, unknown>[];
}

interface SqliteDbLike {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatementLike;
  close: () => void;
}

const MAX_MESSAGES = 400;
const MAX_EVAL_SAMPLES = 200;
const MAX_RECENT_BOT_RUNS = 10;
const JSON_FLUSH_DEBOUNCE_MS = 120;

type CircleTableName =
  | 'channels'
  | 'members'
  | 'repo_routes'
  | 'bots'
  | 'bot_tokens'
  | 'shared_skills'
  | 'shared_mcp_servers'
  | 'messages'
  | 'lessons'
  | 'eval_samples'
  | 'offline_queue'
  | 'ignored_alerts';

const ALL_CIRCLE_TABLES: readonly CircleTableName[] = [
  'channels',
  'members',
  'repo_routes',
  'bots',
  'bot_tokens',
  'shared_skills',
  'shared_mcp_servers',
  'messages',
  'lessons',
  'eval_samples',
  'offline_queue',
  'ignored_alerts',
];

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a, 'utf8').digest();
  const hashB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

function loadNodeSqlite(): { DatabaseSync?: new (location: string) => SqliteDbLike } | undefined {
  try {
    if (typeof require === 'function') {
      return require('node:sqlite') as { DatabaseSync?: new (location: string) => SqliteDbLike };
    }
  } catch {
    // fallback to createRequire in ESM runtime
  }
  try {
    if (import.meta.url) {
      const req = createRequire(import.meta.url);
      return req('node:sqlite') as { DatabaseSync?: new (location: string) => SqliteDbLike };
    }
  } catch {
    // Node < 22.5 without built-in node:sqlite
  }
  return undefined;
}

function tryOpenSqlite(dbPath: string): SqliteDbLike | undefined {
  try {
    const mod = loadNodeSqlite();
    if (typeof mod?.DatabaseSync !== 'function') return undefined;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    const db = new mod.DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS circle_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS members (
        id TEXT PRIMARY KEY,
        handle TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS repo_routes (
        repo_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        handle TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bot_tokens (
        bot_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shared_skills (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shared_mcp_servers (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lessons (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        last_seen_at INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS eval_samples (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS offline_queue (
        id TEXT PRIMARY KEY,
        target_handle TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ignored_alerts (
        fingerprint TEXT PRIMARY KEY,
        ignored_until INTEGER NOT NULL
      );
    `);
    return db;
  } catch {
    return undefined;
  }
}

export function extractMentions(content: string): readonly string[] {
  const handles = new Set<string>();
  for (const match of content.matchAll(/@([a-zA-Z0-9_\u4e00-\u9fff-]{2,48})/gu)) {
    const raw = match[1]?.trim();
    if (raw) handles.add(raw);
  }
  return [...handles];
}

export interface CircleHubStoreOptions {
  /** SQLite 文件路径（传 `:memory:` 用于测试；若提供 `persistenceAdapter` 则委托给外部多圈子注册表持久化）。 */
  readonly dbPath: string;
  readonly circleId?: string;
  readonly circleName?: string;
  readonly inviteCode?: string;
  readonly maxHops?: number;
  readonly gitlabBaseUrl?: string;
  readonly gitlabToken?: string;
  readonly gitlabWebhookSecret?: string;
  readonly persistenceAdapter?: CircleStorePersistenceAdapter;
  readonly now?: () => number;
}

export class CircleHubStore {
  private readonly dbPath: string;
  private readonly sqlite?: SqliteDbLike;
  private readonly persistenceAdapter?: CircleStorePersistenceAdapter;
  private readonly now: () => number;
  private data: PersistedHubData;
  private jsonFlushTimer?: ReturnType<typeof setTimeout>;
  private jsonDirty = false;
  private jsonWriteEpoch = 0;
  private jsonInFlight = 0;
  private jsonWriteChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options: CircleHubStoreOptions) {
    this.dbPath = options.dbPath;
    this.persistenceAdapter = options.persistenceAdapter;
    this.now = options.now ?? (() => Date.now());
    this.sqlite = options.persistenceAdapter ? undefined : tryOpenSqlite(options.dbPath);
    const loaded = this.loadPersisted();
    if (loaded) {
      this.data = {
        ...loaded,
        sharedSkills: loaded.sharedSkills ?? [],
        sharedMcpServers: loaded.sharedMcpServers ?? [],
        createdAt: loaded.createdAt ?? loaded.updatedAt,
        ...(options.circleName ? { circleName: options.circleName } : {}),
        ...(options.inviteCode ? { inviteCode: options.inviteCode } : {}),
        ...(options.gitlabBaseUrl !== undefined ? { gitlabBaseUrl: options.gitlabBaseUrl } : {}),
        ...(options.gitlabToken !== undefined ? { gitlabToken: options.gitlabToken } : {}),
        ...(options.gitlabWebhookSecret !== undefined ? { gitlabWebhookSecret: options.gitlabWebhookSecret } : {}),
      };
      this.persist();
    } else {
      const ts = this.now();
      this.data = {
        circleId: options.circleId?.trim() || `circle-${randomUUID().slice(0, 8)}`,
        circleName: options.circleName?.trim() || 'Halo 核心研发圈',
        inviteCode: options.inviteCode?.trim() || `halo-${randomBytes(4).toString('hex')}`,
        maxHops: options.maxHops ?? 3,
        ...(options.gitlabBaseUrl?.trim() ? { gitlabBaseUrl: options.gitlabBaseUrl.trim() } : {}),
        ...(options.gitlabToken?.trim() ? { gitlabToken: options.gitlabToken.trim() } : {}),
        ...(options.gitlabWebhookSecret?.trim() ? { gitlabWebhookSecret: options.gitlabWebhookSecret.trim() } : {}),
        channels: createDefaultChannels(),
        members: [],
        repoRoutes: [],
        bots: createDefaultBots(ts),
        botTokens: [],
        sharedSkills: [],
        sharedMcpServers: [],
        messages: [],
        lessons: [],
        evalSamples: [],
        offlineQueue: [],
        ignoredAlerts: [],
        createdAt: ts,
        updatedAt: ts,
      };
      this.persist();
    }
  }

  get storageEngine(): 'sqlite-wal' | 'json-wal' {
    if (this.persistenceAdapter) return this.persistenceAdapter.engine;
    return this.sqlite ? 'sqlite-wal' : 'json-wal';
  }

  get circleId(): string {
    return this.data.circleId;
  }

  get circleName(): string {
    return this.data.circleName;
  }

  get createdAt(): number {
    return this.data.createdAt;
  }

  get inviteCode(): string {
    return this.data.inviteCode;
  }

  get maxHops(): number {
    return this.data.maxHops;
  }

  getRuntimeGitlabConfig(): {
    readonly gitlabBaseUrl?: string;
    readonly gitlabToken?: string;
    readonly gitlabWebhookSecret?: string;
  } {
    return {
      ...(this.data.gitlabBaseUrl ? { gitlabBaseUrl: this.data.gitlabBaseUrl } : {}),
      ...(this.data.gitlabToken ? { gitlabToken: this.data.gitlabToken } : {}),
      ...(this.data.gitlabWebhookSecret ? { gitlabWebhookSecret: this.data.gitlabWebhookSecret } : {}),
    };
  }

  getServerSettings(): CircleServerSettingsView {
    return {
      circleName: this.data.circleName,
      inviteCode: this.data.inviteCode,
      gitlabBaseUrl: this.data.gitlabBaseUrl ?? '',
      hasGitlabToken: Boolean(this.data.gitlabToken?.trim()),
      hasWebhookSecret: Boolean(this.data.gitlabWebhookSecret?.trim()),
      maxHops: this.data.maxHops,
      webhookPath: `/api/webhooks/gitlab/${this.data.circleId}`,
    };
  }

  /** 运行期动态修改圈子配置（免重启 Docker 容器立即生效）。 */
  updateServerSettings(patch: {
    readonly circleName?: string;
    readonly inviteCode?: string;
    readonly gitlabBaseUrl?: string;
    readonly gitlabToken?: string;
    readonly gitlabWebhookSecret?: string;
    readonly maxHops?: number;
  }): CircleServerSettingsView {
    const next: PersistedHubData = {
      ...this.data,
      ...(patch.circleName?.trim() ? { circleName: patch.circleName.trim() } : {}),
      ...(patch.inviteCode?.trim() ? { inviteCode: patch.inviteCode.trim() } : {}),
      ...(patch.gitlabBaseUrl !== undefined ? { gitlabBaseUrl: patch.gitlabBaseUrl.trim() || undefined } : {}),
      ...(patch.gitlabToken !== undefined ? { gitlabToken: patch.gitlabToken.trim() || undefined } : {}),
      ...(patch.gitlabWebhookSecret !== undefined
        ? { gitlabWebhookSecret: patch.gitlabWebhookSecret.trim() || undefined }
        : {}),
      ...(patch.maxHops !== undefined ? { maxHops: Math.max(1, Math.min(8, patch.maxHops)) } : {}),
    };
    this.data = next;
    this.persist([]);
    return this.getServerSettings();
  }

  close(): void {
    this.closed = true;
    this.flushJsonSync();
    this.sqlite?.close();
  }

  flushJsonSync(): void {
    if (this.jsonFlushTimer) {
      clearTimeout(this.jsonFlushTimer);
      this.jsonFlushTimer = undefined;
    }
    if ((!this.jsonDirty && this.jsonInFlight === 0) || this.sqlite || this.persistenceAdapter) return;
    this.jsonDirty = false;
    this.jsonWriteEpoch += 1;
    const filePath = this.jsonFallbackPath();
    if (filePath === ':memory:') return;
    mkdirSync(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${randomUUID().slice(0, 6)}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(this.data), 'utf8');
    renameSync(tmpPath, filePath);
  }

  private scheduleJsonFlush(): void {
    if (this.closed) {
      this.flushJsonSync();
      return;
    }
    this.jsonDirty = true;
    if (this.jsonFlushTimer) return;
    this.jsonFlushTimer = setTimeout(() => {
      this.jsonFlushTimer = undefined;
      if (!this.jsonDirty || this.closed) return;
      this.jsonDirty = false;
      const filePath = this.jsonFallbackPath();
      if (filePath === ':memory:') return;
      const epoch = this.jsonWriteEpoch;
      const serialized = JSON.stringify(this.data);
      this.jsonInFlight += 1;
      this.jsonWriteChain = this.jsonWriteChain
        .then(async () => {
          if (this.closed || epoch !== this.jsonWriteEpoch) return;
          await mkdir(dirname(filePath), { recursive: true });
          const tmpPath = `${filePath}.${randomUUID().slice(0, 6)}.tmp`;
          await writeFile(tmpPath, serialized, 'utf8');
          if (this.closed || epoch !== this.jsonWriteEpoch) {
            await rm(tmpPath, { force: true }).catch(() => undefined);
            return;
          }
          try {
            await rename(tmpPath, filePath);
          } catch (err) {
            await rm(tmpPath, { force: true }).catch(() => undefined);
            throw err;
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.jsonInFlight -= 1;
        });
    }, JSON_FLUSH_DEBOUNCE_MS);
    this.jsonFlushTimer.unref?.();
  }

  private jsonFallbackPath(): string {
    return this.dbPath === ':memory:' ? ':memory:' : `${this.dbPath}.json`;
  }

  private loadPersisted(): PersistedHubData | undefined {
    if (this.persistenceAdapter) {
      return this.persistenceAdapter.load();
    }
    if (this.sqlite) {
      const metaRow = this.sqlite.prepare('SELECT value FROM circle_meta WHERE key = ?').get('core');
      if (!metaRow || typeof metaRow.value !== 'string') return undefined;
      try {
        const meta = JSON.parse(metaRow.value) as {
          circleId: string;
          circleName: string;
          inviteCode: string;
          maxHops: number;
          gitlabBaseUrl?: string;
          gitlabToken?: string;
          gitlabWebhookSecret?: string;
          createdAt?: number;
          updatedAt: number;
          channelReadCursors?: Readonly<Record<string, Readonly<Record<string, number>>>>;
        };
        const parseRows = <T>(sql: string): T[] =>
          this.sqlite!
            .prepare(sql)
            .all()
            .map((r) => JSON.parse(String(r.payload)) as T);

        const ignoredAlerts = this.sqlite
          .prepare('SELECT fingerprint, ignored_until FROM ignored_alerts')
          .all()
          .map((r) => ({
            fingerprint: String(r.fingerprint),
            ignoredUntil: Number(r.ignored_until),
          }));

        return {
          circleId: meta.circleId,
          circleName: meta.circleName,
          inviteCode: meta.inviteCode,
          maxHops: meta.maxHops ?? 3,
          ...(meta.gitlabBaseUrl ? { gitlabBaseUrl: meta.gitlabBaseUrl } : {}),
          ...(meta.gitlabToken ? { gitlabToken: meta.gitlabToken } : {}),
          ...(meta.gitlabWebhookSecret ? { gitlabWebhookSecret: meta.gitlabWebhookSecret } : {}),
          channels: parseRows<CircleChannelView>('SELECT payload FROM channels ORDER BY sort_order ASC'),
          members: parseRows<CircleMemberView>('SELECT payload FROM members'),
          repoRoutes: parseRows<CircleRepoRoute>('SELECT payload FROM repo_routes'),
          bots: parseRows<CircleBotView>('SELECT payload FROM bots'),
          botTokens: parseRows<BotTokenRecord>('SELECT payload FROM bot_tokens'),
          sharedSkills: parseRows<CircleSharedSkill>('SELECT payload FROM shared_skills'),
          sharedMcpServers: parseRows<StoredSharedMcpServer>('SELECT payload FROM shared_mcp_servers'),
          messages: parseRows<CircleMessageView>('SELECT payload FROM messages ORDER BY created_at ASC'),
          lessons: parseRows<CircleLessonView>('SELECT payload FROM lessons ORDER BY last_seen_at DESC'),
          evalSamples: parseRows<CircleEvalSample>('SELECT payload FROM eval_samples ORDER BY created_at DESC'),
          offlineQueue: parseRows<OfflineTaskRecord>('SELECT payload FROM offline_queue'),
          ignoredAlerts,
          ...(meta.channelReadCursors ? { channelReadCursors: meta.channelReadCursors } : {}),
          createdAt: meta.createdAt ?? meta.updatedAt,
          updatedAt: meta.updatedAt,
        };
      } catch {
        return undefined;
      }
    }

    const filePath = this.jsonFallbackPath();
    if (filePath === ':memory:' || !existsSync(filePath)) return undefined;
    try {
      return JSON.parse(readFileSync(filePath, 'utf8')) as PersistedHubData;
    } catch {
      return undefined;
    }
  }

  private persist(dirtyTables?: readonly CircleTableName[]): void {
    const ts = this.now();
    this.data = { ...this.data, updatedAt: ts };

    if (this.persistenceAdapter) {
      this.persistenceAdapter.save(this.data);
      return;
    }

    if (this.sqlite) {
      const db = this.sqlite;
      const tablesToWrite = dirtyTables === undefined ? ALL_CIRCLE_TABLES : dirtyTables;
      const dirty = new Set<CircleTableName>(tablesToWrite);
      db.exec('BEGIN');
      try {
        db.prepare('INSERT OR REPLACE INTO circle_meta (key, value) VALUES (?, ?)').run(
          'core',
          JSON.stringify({
            circleId: this.data.circleId,
            circleName: this.data.circleName,
            inviteCode: this.data.inviteCode,
            maxHops: this.data.maxHops,
            ...(this.data.gitlabBaseUrl ? { gitlabBaseUrl: this.data.gitlabBaseUrl } : {}),
            ...(this.data.gitlabToken ? { gitlabToken: this.data.gitlabToken } : {}),
            ...(this.data.gitlabWebhookSecret ? { gitlabWebhookSecret: this.data.gitlabWebhookSecret } : {}),
            createdAt: this.data.createdAt,
            updatedAt: this.data.updatedAt,
            ...(this.data.channelReadCursors ? { channelReadCursors: this.data.channelReadCursors } : {}),
          }),
        );

        const replaceAll = (
          table: CircleTableName,
          insertSql: string,
          rows: readonly (readonly unknown[])[],
        ) => {
          if (!dirty.has(table)) return;
          db.exec(`DELETE FROM ${table}`);
          const stmt = db.prepare(insertSql);
          for (const args of rows) stmt.run(...args);
        };

        replaceAll(
          'channels',
          'INSERT INTO channels (id, payload, sort_order) VALUES (?, ?, ?)',
          dirty.has('channels') ? this.data.channels.map((ch, idx) => [ch.id, JSON.stringify(ch), idx]) : [],
        );
        replaceAll(
          'members',
          'INSERT INTO members (id, handle, payload) VALUES (?, ?, ?)',
          dirty.has('members') ? this.data.members.map((m) => [m.id, m.handle, JSON.stringify(m)]) : [],
        );
        replaceAll(
          'repo_routes',
          'INSERT INTO repo_routes (repo_key, payload) VALUES (?, ?)',
          dirty.has('repo_routes') ? this.data.repoRoutes.map((r) => [r.repoKey, JSON.stringify(r)]) : [],
        );
        replaceAll(
          'bots',
          'INSERT INTO bots (id, handle, payload) VALUES (?, ?, ?)',
          dirty.has('bots') ? this.data.bots.map((b) => [b.id, b.handle, JSON.stringify(b)]) : [],
        );
        replaceAll(
          'bot_tokens',
          'INSERT INTO bot_tokens (bot_id, token_hash, payload) VALUES (?, ?, ?)',
          dirty.has('bot_tokens') ? this.data.botTokens.map((t) => [t.botId, t.tokenHash, JSON.stringify(t)]) : [],
        );
        replaceAll(
          'shared_skills',
          'INSERT INTO shared_skills (id, payload) VALUES (?, ?)',
          dirty.has('shared_skills') ? (this.data.sharedSkills ?? []).map((s) => [s.id, JSON.stringify(s)]) : [],
        );
        replaceAll(
          'shared_mcp_servers',
          'INSERT INTO shared_mcp_servers (id, payload) VALUES (?, ?)',
          dirty.has('shared_mcp_servers') ? (this.data.sharedMcpServers ?? []).map((s) => [s.id, JSON.stringify(s)]) : [],
        );
        replaceAll(
          'messages',
          'INSERT INTO messages (id, channel_id, created_at, payload) VALUES (?, ?, ?, ?)',
          dirty.has('messages') ? this.data.messages.map((msg) => [msg.id, msg.channelId, msg.createdAt, JSON.stringify(msg)]) : [],
        );
        replaceAll(
          'lessons',
          'INSERT INTO lessons (id, status, last_seen_at, payload) VALUES (?, ?, ?, ?)',
          dirty.has('lessons') ? this.data.lessons.map((l) => [l.id, l.status, l.lastSeenAt, JSON.stringify(l)]) : [],
        );
        replaceAll(
          'eval_samples',
          'INSERT INTO eval_samples (id, created_at, payload) VALUES (?, ?, ?)',
          dirty.has('eval_samples') ? this.data.evalSamples.map((s) => [s.id, s.createdAt, JSON.stringify(s)]) : [],
        );
        replaceAll(
          'offline_queue',
          'INSERT INTO offline_queue (id, target_handle, payload) VALUES (?, ?, ?)',
          dirty.has('offline_queue') ? this.data.offlineQueue.map((q) => [q.id, q.targetHandle, JSON.stringify(q)]) : [],
        );
        replaceAll(
          'ignored_alerts',
          'INSERT INTO ignored_alerts (fingerprint, ignored_until) VALUES (?, ?)',
          dirty.has('ignored_alerts') ? this.data.ignoredAlerts.map((a) => [a.fingerprint, a.ignoredUntil]) : [],
        );

        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return;
    }

    const filePath = this.jsonFallbackPath();
    if (filePath === ':memory:') return;
    this.scheduleJsonFlush();
  }

  validateInviteCode(code: string): boolean {
    return timingSafeStringEqual(code.trim(), this.data.inviteCode);
  }

  verifyBotToken(rawToken: string): { readonly botId: string; readonly handle: string } | undefined {
    const hashed = sha256Hex(rawToken.trim());
    let hit: BotTokenRecord | undefined;
    for (const record of this.data.botTokens) {
      if (timingSafeStringEqual(record.tokenHash, hashed)) {
        hit = record;
      }
    }
    return hit ? { botId: hit.botId, handle: hit.handle } : undefined;
  }

  /** 新建自定义频道；名称为空或 slug 重复时抛错。 */
  createChannel(input: {
    readonly name: string;
    readonly slug?: string;
    readonly description?: string;
  }): CircleChannelView {
    const name = input.name.trim();
    if (!name) throw new Error('频道名称不能为空');
    const normalizedSlug = (input.slug ?? '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/gu, '-')
      .replace(/^-+|-+$/gu, '');
    const derivedSlug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-+|-+$/gu, '');
    const slug = normalizedSlug || derivedSlug || `ch-${randomUUID().slice(0, 6)}`;
    const id = `ch-${slug}`;
    if (this.data.channels.some((ch) => ch.id === id || ch.slug === slug)) {
      throw new Error(`频道 slug 已存在：${slug}`);
    }
    const channel: CircleChannelView = {
      id,
      slug,
      name,
      kind: 'custom',
      ...(input.description?.trim() ? { description: input.description.trim() } : {}),
      unreadCount: 0,
    };
    this.data = { ...this.data, channels: [...this.data.channels, channel] };
    this.persist(['channels']);
    return channel;
  }

  /** 删除自定义频道及该频道消息、已读游标；默认频道受保护。 */
  deleteChannel(channelId: string): boolean {
    if (['ch-lobby', 'ch-alerts', 'ch-evolution'].includes(channelId)) return false;
    if (!this.data.channels.some((ch) => ch.id === channelId)) return false;
    const channelReadCursors: Record<string, Record<string, number>> = {};
    for (const [handle, cursors] of Object.entries(this.data.channelReadCursors ?? {})) {
      const rest: Record<string, number> = {};
      for (const [cid, at] of Object.entries(cursors)) {
        if (cid !== channelId) rest[cid] = at;
      }
      channelReadCursors[handle] = rest;
    }
    this.data = {
      ...this.data,
      channels: this.data.channels.filter((ch) => ch.id !== channelId),
      messages: this.data.messages.filter((msg) => msg.channelId !== channelId),
      offlineQueue: this.data.offlineQueue.filter((q) => q.channelId !== channelId),
      channelReadCursors,
    };
    this.persist(['channels', 'messages', 'offline_queue']);
    return true;
  }

  /** 推进某成员在指定频道的已读游标（单调递增，避免乱序回退）。 */
  markChannelRead(handle: string, channelId: string, readAt?: number): void {
    const at = readAt ?? this.now();
    const memberCursors = this.data.channelReadCursors?.[handle] ?? {};
    const prev = memberCursors[channelId] ?? 0;
    const next = Math.max(prev, at);
    if (next === prev) return;
    this.data = {
      ...this.data,
      channelReadCursors: {
        ...(this.data.channelReadCursors ?? {}),
        [handle]: { ...memberCursors, [channelId]: next },
      },
    };
    this.persist([]);
  }

  /** 构建发给某位成员的完整快照（自动标出 `isSelf`、按该成员已读游标计算未读数并聚合待拍板 Inbox）。 */
  getSnapshot(viewerHandle?: string): CircleHubSnapshot {
    const members = this.data.members.map((m) => ({
      ...m,
      ...(viewerHandle && m.handle === viewerHandle ? { isSelf: true } : { isSelf: false }),
    }));
    const memberCursors = viewerHandle ? this.data.channelReadCursors?.[viewerHandle] : undefined;
    const channels = viewerHandle
      ? this.data.channels.map((ch) => ({
          ...ch,
          unreadCount: this.data.messages.filter(
            (msg) =>
              msg.channelId === ch.id &&
              msg.createdAt > (memberCursors?.[ch.id] ?? 0) &&
              msg.senderHandle !== viewerHandle,
          ).length,
        }))
      : this.data.channels;
    const inbox = this.computeInbox(viewerHandle);
    return {
      circleId: this.data.circleId,
      circleName: this.data.circleName,
      inviteCode: this.data.inviteCode,
      serverSettings: this.getServerSettings(),
      channels,
      members,
      repoRoutes: this.data.repoRoutes,
      bots: this.data.bots,
      sharedSkills: this.data.sharedSkills ?? [],
      sharedMcpServers: (this.data.sharedMcpServers ?? []).map(redactSharedMcpServer),
      messages: this.data.messages,
      lessons: this.data.lessons,
      evalSamples: this.data.evalSamples,
      inbox,
      updatedAt: this.data.updatedAt,
    };
  }

  private computeInbox(viewerHandle?: string): readonly CircleInboxItem[] {
    const items: CircleInboxItem[] = [];
    for (const msg of this.data.messages) {
      if (msg.task) {
        const task = msg.task;
        const relevant = !viewerHandle || task.targetHandle === viewerHandle || task.initiatorHandle === viewerHandle;
        if (!relevant) continue;
        if (task.status === 'awaiting_decision') {
          items.push({
            id: `inbox-task-${task.id}`,
            kind: 'task_decision',
            title: `${task.repoKey ? `[${task.repoKey}] ` : ''}${task.summary || task.prompt.slice(0, 48)}`,
            subtitle: `@${task.targetHandle} · ${task.appliedLevel} 等待拍板`,
            channelId: msg.channelId,
            messageId: msg.id,
            taskId: task.id,
            createdAt: task.updatedAt,
          });
        } else if (task.status === 'pending_approval') {
          items.push({
            id: `inbox-approve-${task.id}`,
            kind: 'task_approval',
            title: task.prompt.slice(0, 52),
            subtitle: `来自 @${task.initiatorHandle} · L0 免打扰待确认`,
            channelId: msg.channelId,
            messageId: msg.id,
            taskId: task.id,
            createdAt: task.updatedAt,
          });
        } else if (task.status === 'queued_offline' && (!viewerHandle || task.targetHandle === viewerHandle)) {
          items.push({
            id: `inbox-offline-${task.id}`,
            kind: 'offline_task',
            title: task.prompt.slice(0, 52),
            subtitle: `离线排队 · 来自 @${task.initiatorHandle}`,
            channelId: msg.channelId,
            messageId: msg.id,
            taskId: task.id,
            createdAt: task.createdAt,
          });
        }
      }
      if (msg.promotion && msg.promotion.status === 'promotion_proposed') {
        items.push({
          id: `inbox-promo-${msg.promotion.lessonId}`,
          kind: 'promotion_proposal',
          title: `三振晋升 · ${msg.promotion.lessonId} (${msg.promotion.pattern.slice(0, 36)})`,
          subtitle: `Seen ${msg.promotion.distinctDatesCount}x · 推荐 ${msg.promotion.recommendedHardening}`,
          channelId: msg.channelId,
          messageId: msg.id,
          lessonId: msg.promotion.lessonId,
          createdAt: msg.createdAt,
        });
      }
    }
    return items.sort((a, b) => b.createdAt - a.createdAt);
  }

  /** 注册或更新成员 AI 名片，并返回该成员此前积累的离线待办任务。 */
  upsertMember(
    member: Omit<CircleMemberView, 'id' | 'lastSeenAt'> & { readonly id?: string },
  ): { readonly member: CircleMemberView; readonly drainedOfflineTasks: readonly CircleTaskView[] } {
    const ts = this.now();
    const existing = this.data.members.find((m) => m.handle === member.handle || (member.id && m.id === member.id));
    const saved: CircleMemberView = {
      ...existing,
      ...member,
      id: existing?.id ?? member.id ?? `mem-${randomUUID().slice(0, 8)}`,
      lastSeenAt: ts,
    };
    const members = existing
      ? this.data.members.map((m) => (m.id === existing.id ? saved : m))
      : [...this.data.members, saved];

    let drainedOfflineTasks: CircleTaskView[] = [];
    let offlineQueue = this.data.offlineQueue;
    let messages = this.data.messages;
    if (saved.onlineStatus === 'online') {
      const queued = offlineQueue.filter((q) => q.targetHandle === saved.handle);
      if (queued.length > 0) {
        const taskIds = new Set(queued.map((q) => q.taskId));
        offlineQueue = offlineQueue.filter((q) => q.targetHandle !== saved.handle);
        messages = messages.map((msg) => {
          const task = msg.task;
          if (!task || !taskIds.has(task.id) || task.status !== 'queued_offline') return msg;
          const appliedLevel: CircleTrustLevel =
            saved.trustOverrides?.[task.initiatorHandle] ?? saved.trustLevel;
          const canAutoRun = appliedLevel !== 'L0';
          const updated: CircleTaskView = {
            ...task,
            status: canAutoRun ? 'running' : 'pending_approval',
            summary: canAutoRun
              ? `@${saved.handle} 重新上线，已自动开始执行离线排队任务…`
              : `@${saved.handle} 重新上线，但当前为 L0，等待机主确认放行`,
            updatedAt: ts,
          };
          drainedOfflineTasks.push(updated);
          return { ...msg, content: updated.summary ?? msg.content, task: updated };
        });
      }
    }

    this.data = { ...this.data, members, offlineQueue, messages };
    this.persist(
      drainedOfflineTasks.length > 0 ? ['members', 'offline_queue', 'messages'] : ['members'],
    );
    return { member: saved, drainedOfflineTasks };
  }

  setMemberOnlineStatus(handle: string, status: CircleMemberOnlineStatus): void {
    const ts = this.now();
    const members = this.data.members.map((m) => (m.handle === handle ? { ...m, onlineStatus: status, lastSeenAt: ts } : m));
    this.data = { ...this.data, members };
    this.persist(['members']);
  }

  upsertRepoRoute(route: CircleRepoRoute): CircleRepoRoute {
    const exists = this.data.repoRoutes.some((r) => r.repoKey === route.repoKey);
    const repoRoutes = exists
      ? this.data.repoRoutes.map((r) => (r.repoKey === route.repoKey ? route : r))
      : [...this.data.repoRoutes, route];
    this.data = { ...this.data, repoRoutes };
    this.persist(['repo_routes']);
    return route;
  }

  deleteRepoRoute(repoKey: string): void {
    this.data = {
      ...this.data,
      repoRoutes: this.data.repoRoutes.filter((r) => r.repoKey !== repoKey),
    };
    this.persist(['repo_routes']);
  }

  /** 新建或更新云端 Docker Bot；若为 BYO-Docker 且尚无 Token 则签发一次性明文 Token。 */
  upsertBot(
    input: Omit<CircleBotView, 'id' | 'status' | 'tokenPrefix'> & { readonly id?: string },
  ): { readonly bot: CircleBotView; readonly generatedToken?: string } {
    const existing = this.data.bots.find((b) => (input.id && b.id === input.id) || b.handle === input.handle);
    const id = existing?.id ?? input.id ?? `bot-${randomUUID().slice(0, 8)}`;
    let botTokens = this.data.botTokens;
    let tokenPrefix = existing?.tokenPrefix;
    let generatedToken: string | undefined;

    if (input.runtimeMode === 'byo-docker' && !botTokens.some((t) => t.botId === id)) {
      generatedToken = `hcb_${randomBytes(20).toString('hex')}`;
      tokenPrefix = `${generatedToken.slice(0, 10)}...`;
      botTokens = [
        ...botTokens,
        {
          botId: id,
          handle: input.handle,
          tokenHash: sha256Hex(generatedToken),
          tokenPrefix,
          createdAt: this.now(),
        },
      ];
    }

    const nextCronExpression = input.cronExpression?.trim() || undefined;
    const computedNextRunAt =
      input.enabled && input.triggers.includes('cron') && nextCronExpression
        ? computeNextRunAt(nextCronExpression, this.now())
        : undefined;
    const nextModel = input.model?.trim() || undefined;
    const nextReasoningEffort = input.reasoningEffort;
    const nextCustomRules = input.customRules?.trim() || undefined;
    const nextAcpCommand = input.acpCommand?.trim() || undefined;
    const nextAcpArgs = input.acpArgs && input.acpArgs.length > 0 ? input.acpArgs : undefined;
    const {
      cronExpression: _inputCron,
      model: _inputModel,
      reasoningEffort: _inputEffort,
      customRules: _inputCustomRules,
      acpCommand: _inputAcpCommand,
      acpArgs: _inputAcpArgs,
      ...inputRequired
    } = input;
    const bot: CircleBotView = {
      ...inputRequired,
      id,
      status: input.runtimeMode === 'byo-docker' ? existing?.status ?? 'offline' : input.enabled ? 'online' : 'idle',
      ...(existing?.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
      ...(existing?.lastSummary !== undefined ? { lastSummary: existing.lastSummary } : {}),
      ...(existing?.recentRuns !== undefined ? { recentRuns: existing.recentRuns } : {}),
      ...(nextCronExpression ? { cronExpression: nextCronExpression } : {}),
      ...(nextModel ? { model: nextModel } : {}),
      ...(nextReasoningEffort ? { reasoningEffort: nextReasoningEffort } : {}),
      ...(nextCustomRules ? { customRules: nextCustomRules } : {}),
      ...(nextAcpCommand ? { acpCommand: nextAcpCommand } : {}),
      ...(nextAcpArgs ? { acpArgs: nextAcpArgs } : {}),
      ...(computedNextRunAt !== undefined ? { nextRunAt: computedNextRunAt } : {}),
      ...(tokenPrefix ? { tokenPrefix } : {}),
    };
    const bots = existing ? this.data.bots.map((b) => (b.id === id ? bot : b)) : [...this.data.bots, bot];
    this.data = { ...this.data, bots, botTokens };
    this.persist(generatedToken ? ['bots', 'bot_tokens'] : ['bots']);
    return { bot, ...(generatedToken ? { generatedToken } : {}) };
  }

  deleteBot(botId: string): void {
    this.data = {
      ...this.data,
      bots: this.data.bots.filter((b) => b.id !== botId),
      botTokens: this.data.botTokens.filter((t) => t.botId !== botId),
    };
    this.persist(['bots', 'bot_tokens']);
  }

  setBotStatus(botId: string, status: CircleBotView['status'], summary?: string): void {
    const ts = this.now();
    const bots = this.data.bots.map((b) =>
      b.id === botId
        ? {
            ...b,
            status,
            ...(status === 'online' || status === 'idle' ? { lastRunAt: ts } : {}),
            ...(summary ? { lastSummary: summary } : {}),
          }
        : b,
    );
    this.data = { ...this.data, bots };
    this.persist(['bots']);
  }

  /** 启停云端 Bot 并同步状态与下一次 Cron 触发时刻。 */
  toggleBot(botId: string, enabled: boolean): CircleBotView | undefined {
    const bot = this.data.bots.find((b) => b.id === botId);
    if (!bot) return undefined;
    const status: CircleBotView['status'] = enabled
      ? bot.runtimeMode === 'byo-docker'
        ? bot.status
        : 'online'
      : 'idle';
    const nextRunAt =
      enabled && bot.triggers.includes('cron') && bot.cronExpression
        ? computeNextRunAt(bot.cronExpression, this.now())
        : undefined;
    const { nextRunAt: _prevNextRunAt, ...rest } = bot;
    const updated: CircleBotView = {
      ...rest,
      enabled,
      status,
      ...(nextRunAt !== undefined ? { nextRunAt } : {}),
    };
    this.data = { ...this.data, bots: this.data.bots.map((b) => (b.id === botId ? updated : b)) };
    this.persist(['bots']);
    return updated;
  }

  /** 记录一次 Bot 运行开始，并写入最近运行历史（最多 10 条，最新在前）。 */
  recordBotRunStart(botId: string, triggerKind: CircleBotRunTriggerKind): CircleBotRunRecord | undefined {
    const run: CircleBotRunRecord = {
      id: `run-${randomUUID().slice(0, 8)}`,
      startedAt: this.now(),
      status: 'running',
      triggerKind,
    };
    let recorded = false;
    const bots = this.data.bots.map((b) => {
      if (b.id !== botId) return b;
      recorded = true;
      return {
        ...b,
        status: 'running' as const,
        recentRuns: [run, ...(b.recentRuns ?? [])].slice(0, MAX_RECENT_BOT_RUNS),
      };
    });
    if (!recorded) return undefined;
    this.data = { ...this.data, bots };
    this.persist(['bots']);
    return run;
  }

  /** 结束一次 Bot 运行：更新运行记录、最近运行摘要、状态并重新计算下一次 Cron 触发时刻。 */
  recordBotRunFinish(
    botId: string,
    runId: string,
    result: {
      readonly status: 'succeeded' | 'failed';
      readonly executedBackend?: string;
      readonly model?: string;
      readonly appliedRuleSources?: readonly string[];
      readonly appliedMcpNames?: readonly string[];
      readonly summary?: string;
      readonly error?: string;
    },
  ): void {
    const ts = this.now();
    const bots = this.data.bots.map((b) => {
      if (b.id !== botId) return b;
      const recentRuns = (b.recentRuns ?? []).map((r) =>
        r.id === runId
          ? {
              ...r,
              finishedAt: ts,
              status: result.status,
              ...(result.executedBackend !== undefined ? { executedBackend: result.executedBackend } : {}),
              ...(result.model !== undefined ? { model: result.model } : {}),
              ...(result.appliedRuleSources !== undefined ? { appliedRuleSources: result.appliedRuleSources } : {}),
              ...(result.appliedMcpNames !== undefined ? { appliedMcpNames: result.appliedMcpNames } : {}),
              ...(result.summary !== undefined ? { summary: result.summary } : {}),
              ...(result.error !== undefined ? { error: result.error } : {}),
            }
          : r,
      );
      const nextRunAt =
        b.enabled && b.triggers.includes('cron') && b.cronExpression
          ? computeNextRunAt(b.cronExpression, ts)
          : undefined;
      const { nextRunAt: _prevNextRunAt, ...rest } = b;
      return {
        ...rest,
        status: b.enabled ? ('online' as const) : b.status,
        lastRunAt: ts,
        ...(result.summary !== undefined
          ? { lastSummary: result.summary }
          : result.error
            ? { lastSummary: `执行异常：${result.error}` }
            : {}),
        ...(nextRunAt !== undefined ? { nextRunAt } : {}),
        recentRuns: recentRuns.slice(0, MAX_RECENT_BOT_RUNS),
      };
    });
    this.data = { ...this.data, bots };
    this.persist(['bots']);
  }

  /** 新建或更新圈子共享 Skill / 规则包。 */
  upsertSharedSkill(input: {
    readonly id?: string;
    readonly name: string;
    readonly description?: string;
    readonly content: string;
    readonly scope?: string;
    readonly sourceKind?: 'manual' | 'imported';
    readonly importedFrom?: string;
    readonly enabled?: boolean;
  }): CircleSharedSkill {
    const ts = this.now();
    const current = this.data.sharedSkills ?? [];
    const existing = current.find((s) => (input.id && s.id === input.id) || s.name === input.name.trim());
    const saved: CircleSharedSkill = {
      id: existing?.id ?? input.id ?? `csk-${randomUUID().slice(0, 8)}`,
      name: input.name.trim(),
      description: input.description?.trim() ?? existing?.description ?? '',
      content: input.content.trim(),
      ...(input.scope?.trim() ? { scope: input.scope.trim() } : existing?.scope ? { scope: existing.scope } : {}),
      sourceKind: input.sourceKind ?? existing?.sourceKind ?? 'manual',
      ...(input.importedFrom?.trim()
        ? { importedFrom: input.importedFrom.trim() }
        : existing?.importedFrom
          ? { importedFrom: existing.importedFrom }
          : {}),
      enabled: input.enabled ?? existing?.enabled ?? true,
      updatedAt: ts,
    };
    const sharedSkills = existing
      ? current.map((s) => (s.id === existing.id ? saved : s))
      : [saved, ...current];
    this.data = { ...this.data, sharedSkills };
    this.persist(['shared_skills']);
    return saved;
  }

  deleteSharedSkill(skillId: string): void {
    const sharedSkills = (this.data.sharedSkills ?? []).filter((s) => s.id !== skillId);
    const bots = this.data.bots.map((b) =>
      b.skillIds?.includes(skillId)
        ? { ...b, skillIds: b.skillIds.filter((id) => id !== skillId) }
        : b,
    );
    this.data = { ...this.data, sharedSkills, bots };
    this.persist(['shared_skills', 'bots']);
  }

  /** 新建或更新圈子共享 MCP 服务器（敏感 Header/Env 完整保存在 Hub 端，快照视图自动脱敏）。 */
  upsertSharedMcpServer(input: {
    readonly id?: string;
    readonly name: string;
    readonly description?: string;
    readonly transport: 'http' | 'sse' | 'stdio';
    readonly url?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly command?: string;
    readonly args?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly enabled?: boolean;
    readonly readOnlyHint?: boolean;
    readonly importedFrom?: string;
  }): CircleSharedMcpServer {
    const ts = this.now();
    const current = this.data.sharedMcpServers ?? [];
    const existing = current.find((s) => (input.id && s.id === input.id) || s.name === input.name.trim());
    // 编辑已有共享 MCP 时，前端拿不到脱敏后的敏感 Header/Env 值；若未显式覆盖必须原样保留，
    // 避免一次普通编辑把团队共享凭证悄悄清空。
    const mergeSecrets = (
      prev: Readonly<Record<string, string>> | undefined,
      next: Readonly<Record<string, string>> | undefined,
    ): Readonly<Record<string, string>> | undefined => {
      if (!existing) {
        return next && Object.keys(next).length > 0 ? next : undefined;
      }
      if (next === undefined) {
        return prev;
      }
      const merged: Record<string, string> = {};
      let hasAny = false;
      for (const [k, v] of Object.entries(prev ?? {})) {
        if (isSensitiveKey(k)) {
          merged[k] = v;
          hasAny = true;
        }
      }
      for (const [k, v] of Object.entries(next ?? {})) {
        if (typeof v === 'string' && v.trim() === '') continue;
        merged[k] = v;
        hasAny = true;
      }
      return hasAny ? merged : undefined;
    };
    const mergedHeaders = mergeSecrets(existing?.headers, input.headers);
    const mergedEnv = mergeSecrets(existing?.env, input.env);

    const saved: StoredSharedMcpServer = {
      id: existing?.id ?? input.id ?? `cmcp-${randomUUID().slice(0, 8)}`,
      name: input.name.trim(),
      ...(input.description?.trim()
        ? { description: input.description.trim() }
        : existing?.description
          ? { description: existing.description }
          : {}),
      transport: input.transport,
      ...(input.url?.trim() ? { url: input.url.trim() } : input.transport !== 'stdio' && existing?.url ? { url: existing.url } : {}),
      ...(mergedHeaders ? { headers: mergedHeaders } : {}),
      ...(input.command?.trim()
        ? { command: input.command.trim() }
        : input.transport === 'stdio' && existing?.command
          ? { command: existing.command }
          : {}),
      ...(input.args && input.args.length > 0
        ? { args: input.args }
        : input.transport === 'stdio' && existing?.args
          ? { args: existing.args }
          : {}),
      ...(mergedEnv ? { env: mergedEnv } : {}),
      enabled: input.enabled ?? existing?.enabled ?? true,
      ...(input.readOnlyHint !== undefined
        ? { readOnlyHint: input.readOnlyHint }
        : existing?.readOnlyHint !== undefined
          ? { readOnlyHint: existing.readOnlyHint }
          : {}),
      ...(input.importedFrom?.trim()
        ? { importedFrom: input.importedFrom.trim() }
        : existing?.importedFrom
          ? { importedFrom: existing.importedFrom }
          : {}),
      updatedAt: ts,
    };

    const sharedMcpServers = existing
      ? current.map((s) => (s.id === existing.id ? saved : s))
      : [saved, ...current];
    this.data = { ...this.data, sharedMcpServers };
    this.persist(['shared_mcp_servers']);
    return redactSharedMcpServer(saved);
  }

  deleteSharedMcpServer(serverId: string): void {
    const sharedMcpServers = (this.data.sharedMcpServers ?? []).filter((s) => s.id !== serverId);
    const bots = this.data.bots.map((b) =>
      b.mcpServerIds?.includes(serverId)
        ? { ...b, mcpServerIds: b.mcpServerIds.filter((id) => id !== serverId) }
        : b,
    );
    this.data = { ...this.data, sharedMcpServers, bots };
    this.persist(['shared_mcp_servers', 'bots']);
  }

  /** 为某次 Bot 运行拼装完整执行包（含选中共享 Skills、解密后的选中共享 MCP、渐进错题本与负责人路由）。 */
  buildBotRunEnvelope(bot: CircleBotView): CircleBotRunEnvelope {
    const skillIdSet = new Set(bot.skillIds ?? []);
    const resolvedSkills = (this.data.sharedSkills ?? []).filter((s) => s.enabled && skillIdSet.has(s.id));

    const mcpIdSet = new Set(bot.mcpServerIds ?? []);
    const resolvedMcpServers = (this.data.sharedMcpServers ?? []).filter((s) => s.enabled && mcpIdSet.has(s.id));

    const targetRoutes =
      bot.targetRepos.length > 0
        ? this.data.repoRoutes.filter((r) => bot.targetRepos.includes(r.repoKey))
        : this.data.repoRoutes;

    const owners = [...new Set(targetRoutes.flatMap((r) => r.ownerHandles))];
    const ownerHandles = owners.length > 0 ? owners : this.data.members.slice(0, 3).map((m) => m.handle);

    const lessonMap = new Map<string, CircleLessonView>();
    if (bot.useCircleLessons !== false) {
      const repoKeys = bot.targetRepos.length > 0 ? bot.targetRepos : [undefined];
      for (const rk of repoKeys) {
        const list = queryRelevantLessons(this.data.lessons, { ...(rk ? { repoKey: rk } : {}), limit: 8 });
        for (const l of list) lessonMap.set(l.id, l);
      }
    }

    const gl = this.getRuntimeGitlabConfig();
    return {
      circleId: this.data.circleId,
      circleName: this.data.circleName,
      bot,
      resolvedSkills,
      resolvedMcpServers,
      relevantLessons: [...lessonMap.values()].slice(0, 12),
      repoRoutes: targetRoutes,
      ownerHandles,
      ...(bot.builtinMcpGitlab !== false && gl.gitlabBaseUrl
        ? { gitlab: { baseUrl: gl.gitlabBaseUrl, ...(gl.gitlabToken ? { token: gl.gitlabToken } : {}) } }
        : {}),
    };
  }

  private appendMessage(msg: CircleMessageView): CircleMessageView {
    const next = [...this.data.messages, msg].slice(-MAX_MESSAGES);
    this.data = { ...this.data, messages: next };
    this.persist(['messages']);
    return msg;
  }

  /** 解析 @ 提及并创建任务卡片（统一跳数熔断、离线队列与 L0/DND 规则）。 */
  private createMentionTasks(params: {
    readonly channelId: string;
    readonly senderHandle: string;
    readonly content: string;
    readonly traceId: string;
    readonly hopCount: number;
    readonly repoKey?: string;
    readonly mentionHandles?: readonly string[];
    readonly parentMessageId?: string;
  }): {
    readonly dispatchedTasks: readonly { readonly message: CircleMessageView; readonly task: CircleTaskView }[];
    readonly createdTasks: readonly { readonly message: CircleMessageView; readonly task: CircleTaskView }[];
    readonly triggeredBots: readonly CircleBotView[];
  } {
    const ts = this.now();
    const mentions = params.mentionHandles ?? extractMentions(params.content);
    const dispatchedTasks: { readonly message: CircleMessageView; readonly task: CircleTaskView }[] = [];
    const createdTasks: { readonly message: CircleMessageView; readonly task: CircleTaskView }[] = [];
    const triggeredBots: CircleBotView[] = [];

    for (const handle of mentions) {
      const targetBot = this.data.bots.find((b) => b.handle === handle && b.enabled);
      if (targetBot) {
        triggeredBots.push(targetBot);
        continue;
      }

      const targetMember = this.data.members.find((m) => m.handle === handle);
      if (!targetMember) continue;

      const appliedLevel: CircleTrustLevel =
        targetMember.trustOverrides?.[params.senderHandle] ?? targetMember.trustLevel;
      const nextHop = params.hopCount + 1;
      const exceededHops = nextHop > this.data.maxHops;
      const resolvedRepoKey = params.repoKey ?? targetMember.boundRepos[0]?.repoKey;

      let status: CircleTaskStatus;
      let summary: string | undefined;
      if (exceededHops) {
        status = 'circuit_broken';
        summary = `已触发防循环熔断（hop ${nextHop} > 上限 ${this.data.maxHops}），已转人工接管`;
      } else if (targetMember.onlineStatus === 'offline') {
        status = 'queued_offline';
        summary = `@${targetMember.handle} 当前离线，已进入离线待办队列`;
      } else if (targetMember.onlineStatus === 'dnd' || appliedLevel === 'L0') {
        status = 'pending_approval';
        summary = `@${targetMember.handle} 当前处于 L0 / 免打扰模式，等待机主确认放行`;
      } else {
        status = 'running';
        summary = `@${targetMember.handle} 正在以 ${appliedLevel} 档位后台执行…`;
      }

      const task: CircleTaskView = {
        id: `task-${randomUUID().slice(0, 8)}`,
        traceId: params.traceId,
        hopCount: nextHop,
        maxHops: this.data.maxHops,
        initiatorHandle: params.senderHandle,
        targetHandle: targetMember.handle,
        ...(resolvedRepoKey ? { repoKey: resolvedRepoKey } : {}),
        ...(params.parentMessageId ? { parentMessageId: params.parentMessageId } : {}),
        prompt: params.content,
        appliedLevel,
        status,
        ...(summary ? { summary } : {}),
        createdAt: ts,
        updatedAt: ts,
      };

      const taskMsg = this.appendMessage({
        id: `msg-${randomUUID().slice(0, 8)}`,
        channelId: params.channelId,
        kind: 'task_card',
        senderHandle: targetMember.handle,
        senderName: `${targetMember.displayName} 的 AI`,
        ...(targetMember.avatar ? { senderAvatar: targetMember.avatar } : {}),
        senderKind: 'local_ai',
        content: summary ?? task.prompt,
        mentions: [params.senderHandle, targetMember.handle],
        createdAt: ts + 1,
        task,
        replies: [],
      });

      createdTasks.push({ message: taskMsg, task });
      if (status === 'queued_offline') {
        this.data = {
          ...this.data,
          offlineQueue: [
            ...this.data.offlineQueue,
            {
              id: `oq-${randomUUID().slice(0, 8)}`,
              targetHandle: targetMember.handle,
              taskId: task.id,
              messageId: taskMsg.id,
              channelId: params.channelId,
              createdAt: ts,
            },
          ],
        };
        this.persist(['offline_queue']);
      } else if (status === 'running') {
        dispatchedTasks.push({ message: taskMsg, task });
      }
    }

    return { dispatchedTasks, createdTasks, triggeredBots };
  }

  /**
   * 频道发言并自动解析 `@handle`：
   * - 命中队友 AI 时创建任务卡片并校验跳数上限（防 AI 互 @ 死循环）；
   * - 若目标成员离线则入离线队列并标 `queued_offline`；若处于 L0/免打扰则标 `pending_approval`；
   * - 返回新消息、需要实时派发给在线成员的任务列表、全部已创建任务、命中的 Bot 与 traceId。
   */
  postMessage(params: {
    readonly channelId: string;
    readonly senderHandle: string;
    readonly senderName: string;
    readonly senderAvatar?: string;
    readonly senderKind: 'human' | 'local_ai' | 'cloud_bot';
    readonly content: string;
    readonly repoKey?: string;
    readonly traceId?: string;
    readonly hopCount?: number;
  }): {
    readonly message: CircleMessageView;
    readonly dispatchedTasks: readonly { readonly message: CircleMessageView; readonly task: CircleTaskView }[];
    readonly createdTasks: readonly { readonly message: CircleMessageView; readonly task: CircleTaskView }[];
    readonly triggeredBots: readonly CircleBotView[];
    readonly traceId: string;
  } {
    const ts = this.now();
    const mentions = extractMentions(params.content);
    const traceId = params.traceId ?? `tr-${randomUUID().slice(0, 8)}`;
    const hopCount = params.hopCount ?? 0;

    const baseMsg = this.appendMessage({
      id: `msg-${randomUUID().slice(0, 8)}`,
      channelId: params.channelId,
      kind: 'chat',
      senderHandle: params.senderHandle,
      senderName: params.senderName,
      ...(params.senderAvatar ? { senderAvatar: params.senderAvatar } : {}),
      senderKind: params.senderKind,
      content: params.content,
      mentions,
      createdAt: ts,
      replies: [],
    });
    this.markChannelRead(params.senderHandle, params.channelId, baseMsg.createdAt);

    const { dispatchedTasks, createdTasks, triggeredBots } = this.createMentionTasks({
      channelId: params.channelId,
      senderHandle: params.senderHandle,
      content: params.content,
      traceId,
      hopCount,
      ...(params.repoKey ? { repoKey: params.repoKey } : {}),
    });

    return { message: baseMsg, dispatchedTasks, createdTasks, triggeredBots, traceId };
  }

  /**
   * 在某条消息的 Thread 中追加回复，并把新回复中的 `@handle` 解析为同频道后续跟进任务（双向 ChatOps）：
   * - 命中云端 Bot 则触发执行；命中成员则携带原议题摘要 + 最近 3 条回复 + 新指令创建 follow-up `task_card`；
   * - 沿用父任务 traceId / repoKey，并统一应用跳数熔断、离线队列与 L0/DND 规则。
   */
  replyThread(params: {
    readonly messageId: string;
    readonly senderHandle: string;
    readonly senderName: string;
    readonly senderAvatar?: string;
    readonly senderKind: 'human' | 'local_ai' | 'cloud_bot';
    readonly content: string;
    readonly repoKey?: string;
    readonly traceId?: string;
    readonly hopCount?: number;
  }): {
    readonly message?: CircleMessageView;
    readonly reply?: CircleThreadReply;
    readonly dispatchedTasks: readonly { readonly message: CircleMessageView; readonly task: CircleTaskView }[];
    readonly createdTasks: readonly { readonly message: CircleMessageView; readonly task: CircleTaskView }[];
    readonly triggeredBots: readonly CircleBotView[];
    readonly traceId: string;
  } {
    const parentMsg = this.data.messages.find((m) => m.id === params.messageId);
    const traceId = params.traceId ?? parentMsg?.task?.traceId ?? `tr-${randomUUID().slice(0, 8)}`;
    if (!parentMsg) {
      return { dispatchedTasks: [], createdTasks: [], triggeredBots: [], traceId };
    }

    const reply: CircleThreadReply = {
      id: `rep-${randomUUID().slice(0, 8)}`,
      senderHandle: params.senderHandle,
      senderName: params.senderName,
      ...(params.senderAvatar ? { senderAvatar: params.senderAvatar } : {}),
      senderKind: params.senderKind,
      content: params.content,
      createdAt: this.now(),
    };
    const updatedParent: CircleMessageView = {
      ...parentMsg,
      replies: [...parentMsg.replies, reply],
    };
    this.data = {
      ...this.data,
      messages: this.data.messages.map((msg) => (msg.id === parentMsg.id ? updatedParent : msg)),
    };
    this.persist(['messages']);

    const mentions = extractMentions(params.content);
    if (mentions.length === 0) {
      return { message: updatedParent, reply, dispatchedTasks: [], createdTasks: [], triggeredBots: [], traceId };
    }

    const parentSummary = parentMsg.task?.summary || parentMsg.content;
    const recentReplies = parentMsg.replies
      .slice(-3)
      .map((r) => `@${r.senderHandle}: ${r.content.slice(0, 200)}`);
    const prompt = [
      `[Thread 跟进 · ${parentMsg.id}]`,
      `原议题：${parentSummary.slice(0, 240)}`,
      ...(recentReplies.length > 0 ? [`最近 Thread 回复：\n${recentReplies.join('\n')}`] : []),
      `新指令：${params.content}`,
    ].join('\n');

    const effectiveHopCount =
      params.hopCount !== undefined
        ? params.hopCount
        : params.senderKind === 'human'
          ? 0
          : (parentMsg.task?.hopCount ?? 0);

    const { dispatchedTasks, createdTasks, triggeredBots } = this.createMentionTasks({
      channelId: parentMsg.channelId,
      senderHandle: params.senderHandle,
      content: prompt,
      mentionHandles: mentions,
      traceId,
      hopCount: effectiveHopCount,
      parentMessageId: parentMsg.id,
      ...(params.repoKey ?? parentMsg.task?.repoKey ?? parentMsg.radarAlert?.affectedRepos[0]
        ? { repoKey: params.repoKey ?? parentMsg.task?.repoKey ?? parentMsg.radarAlert?.affectedRepos[0] }
        : {}),
    });

    return {
      message: updatedParent,
      reply,
      dispatchedTasks,
      createdTasks,
      triggeredBots,
      traceId,
    };
  }

  /** 更新任务执行进展、交付证明包、Worktree Diff 与联动 MR。 */
  updateTask(
    taskId: string,
    patch: {
      readonly status?: CircleTaskStatus;
      readonly summary?: string;
      readonly worktreeBranch?: string;
      readonly worktreePath?: string;
      readonly diffAdditions?: number;
      readonly diffDeletions?: number;
      readonly changedFiles?: readonly string[];
      readonly diffPreview?: string;
      readonly proof?: CircleVerificationProof;
      readonly linkedMrs?: readonly CircleLinkedMr[];
      readonly rejectionReason?: string;
      readonly stage?: CircleTaskStage;
      readonly stageUpdatedAt?: number;
      readonly cancelledBy?: string;
    },
  ): CircleTaskView | undefined {
    const ts = this.now();
    let updatedTask: CircleTaskView | undefined;
    let parentMessageId: string | undefined;
    const messages = this.data.messages.map((msg) => {
      if (msg.task?.id !== taskId) return msg;
      parentMessageId = msg.task.parentMessageId;
      updatedTask = {
        ...msg.task,
        ...patch,
        ...(patch.stage !== undefined && patch.stageUpdatedAt === undefined ? { stageUpdatedAt: ts } : {}),
        updatedAt: ts,
      };
      return {
        ...msg,
        content: patch.summary ?? msg.content,
        task: updatedTask,
      };
    });
    if (!updatedTask) return undefined;
    const finalTask = updatedTask;
    const parentId = parentMessageId;
    const summary = patch.summary?.trim();
    if (
      parentId &&
      patch.status &&
      ['approved', 'awaiting_decision', 'failed'].includes(patch.status) &&
      summary
    ) {
      const parentIndex = messages.findIndex((m) => m.id === parentId);
      const parent = parentIndex >= 0 ? messages[parentIndex] : undefined;
      const replyContent = `[${finalTask.id}] ${summary.slice(0, 180)}`;
      if (parent && !parent.replies.some((r) => r.content === replyContent)) {
        const targetMember = this.data.members.find((m) => m.handle === finalTask.targetHandle);
        const reply: CircleThreadReply = {
          id: `rep-${randomUUID().slice(0, 8)}`,
          senderHandle: finalTask.targetHandle,
          senderName: targetMember ? `${targetMember.displayName} 的 AI` : `${finalTask.targetHandle} 的 AI`,
          ...(targetMember?.avatar ? { senderAvatar: targetMember.avatar } : {}),
          senderKind: 'local_ai',
          content: replyContent,
          createdAt: ts,
        };
        messages[parentIndex] = { ...parent, replies: [...parent.replies, reply] };
      }
    }
    this.data = { ...this.data, messages };
    this.persist(['messages']);
    return finalTask;
  }

  /** 机主取消正在执行 / 待审批 / 离线排队的任务，并清理离线队列与阶段状态。 */
  cancelTask(taskId: string, actorHandle: string): CircleTaskView | undefined {
    const found = this.findTask(taskId);
    if (!found) return undefined;
    if (!['running', 'pending_approval', 'queued_offline'].includes(found.task.status)) return undefined;
    const cancelled = this.updateTask(taskId, {
      status: 'cancelled',
      cancelledBy: actorHandle,
      stage: undefined,
      stageUpdatedAt: undefined,
      summary: `已由 @${actorHandle} 取消任务`,
    });
    if (cancelled) {
      this.data = {
        ...this.data,
        offlineQueue: this.data.offlineQueue.filter((q) => q.taskId !== taskId),
      };
      this.persist(['offline_queue']);
    }
    return cancelled;
  }

  /** 重试失败 / 取消 / 熔断 / 打回的任务，按目标成员在线与信任状态决定直派、离线排队或等待放行。 */
  retryTask(
    taskId: string,
    actorHandle: string,
  ): { readonly message: CircleMessageView; readonly task: CircleTaskView; readonly shouldDispatch: boolean } | undefined {
    const found = this.findTask(taskId);
    if (!found) return undefined;
    if (!['failed', 'cancelled', 'circuit_broken', 'rejected'].includes(found.task.status)) return undefined;
    const task = found.task;
    const targetMember = this.data.members.find((m) => m.handle === task.targetHandle);
    const appliedLevel: CircleTrustLevel =
      targetMember?.trustOverrides?.[task.initiatorHandle] ?? targetMember?.trustLevel ?? task.appliedLevel;
    const ts = this.now();

    let status: CircleTaskStatus;
    let summary: string;
    if (!targetMember || targetMember.onlineStatus === 'offline') {
      status = 'queued_offline';
      summary = `@${task.targetHandle} 当前离线，已由 @${actorHandle} 重试并进入离线待办队列`;
    } else if (targetMember.onlineStatus === 'dnd' || appliedLevel === 'L0') {
      status = 'pending_approval';
      summary = `@${task.targetHandle} 当前处于 L0 / 免打扰模式，已由 @${actorHandle} 重试并等待机主确认放行`;
    } else {
      status = 'running';
      summary = `@${task.targetHandle} 已由 @${actorHandle} 重试，后台执行中…`;
    }

    const updated = this.updateTask(taskId, {
      status,
      summary,
      rejectionReason: undefined,
      cancelledBy: undefined,
      proof: undefined,
      stage: undefined,
      stageUpdatedAt: undefined,
    });
    if (!updated) return undefined;

    if (status === 'queued_offline') {
      this.data = {
        ...this.data,
        offlineQueue: [
          ...this.data.offlineQueue.filter((q) => q.taskId !== taskId),
          {
            id: `oq-${randomUUID().slice(0, 8)}`,
            targetHandle: task.targetHandle,
            taskId: task.id,
            messageId: found.message.id,
            channelId: found.message.channelId,
            createdAt: ts,
          },
        ],
      };
      this.persist();
    }

    const after = this.findTask(taskId);
    return after
      ? { message: after.message, task: updated, shouldDispatch: status === 'running' }
      : undefined;
  }

  findTask(taskId: string): { readonly message: CircleMessageView; readonly task: CircleTaskView } | undefined {
    for (const msg of this.data.messages) {
      if (msg.task?.id === taskId) return { message: msg, task: msg.task };
    }
    return undefined;
  }

  /**
   * 机主一键「打回并记错题」：
   * - 标记任务为 `rejected`；
   * - 自动采集一条成对 `CircleEvalSample`；
   * - 调用进化引擎沉淀/归并错题，若恰好命中不同日期三振则自动在 `#夜间进化` 发出三振晋升提案卡片！
   */
  rejectTaskAndRecordLesson(params: {
    readonly taskId: string;
    readonly reason: string;
    readonly actorHandle: string;
    readonly recordLesson?: boolean;
    readonly scope?: string;
    readonly dateKey?: string;
  }): {
    readonly task?: CircleTaskView;
    readonly lesson?: CircleLessonView;
    readonly triggeredPromotion: boolean;
  } {
    const found = this.findTask(params.taskId);
    if (!found) return { triggeredPromotion: false };
    const updatedTask = this.updateTask(params.taskId, {
      status: 'rejected',
      rejectionReason: params.reason,
      summary: `已由 @${params.actorHandle} 打回：${params.reason}`,
    });

    const scope = params.scope?.trim() || found.task.repoKey || 'cross-repo';
    let lesson: CircleLessonView | undefined;
    let triggeredPromotion = false;

    if (params.recordLesson !== false) {
      const ingested = this.recordLesson({
        scope,
        pattern: params.reason,
        triggerCondition: `在 ${scope} 处理类似任务「${found.task.prompt.slice(0, 60)}」时`,
        summary: `圈子打回 (${found.task.id}): ${params.reason}`,
        source: 'circle_reject',
        ...(params.dateKey ? { dateKey: params.dateKey } : {}),
        ...(found.task.repoKey ? { repoKey: found.task.repoKey } : {}),
        threadMessageId: found.message.id,
        authorHandle: params.actorHandle,
        ownerHandle: found.task.targetHandle,
      });
      lesson = ingested.lesson;
      triggeredPromotion = ingested.triggeredPromotion;
    }

    const evalSample: CircleEvalSample = {
      id: `eval-${randomUUID().slice(0, 8)}`,
      ...(lesson ? { lessonId: lesson.id } : {}),
      scope,
      triggerInput: found.task.prompt,
      ...(found.task.diffPreview ? { failedDiff: found.task.diffPreview } : {}),
      humanFeedback: params.reason,
      createdAt: this.now(),
    };
    this.data = {
      ...this.data,
      evalSamples: [evalSample, ...this.data.evalSamples].slice(0, MAX_EVAL_SAMPLES),
    };
    this.persist(['eval_samples']);

    return {
      ...(updatedTask ? { task: updatedTask } : {}),
      ...(lesson ? { lesson } : {}),
      triggeredPromotion,
    };
  }

  /**
   * 写入/归并错题；若恰好触发三振（不同日期 >= 3），自动在 `#夜间进化` 频道发出带历史回放验证的三振晋升提案卡片。
   */
  recordLesson(input: CandidateLessonInput): {
    readonly accepted: boolean;
    readonly rejectReason?: string;
    readonly merged: boolean;
    readonly triggeredPromotion: boolean;
    readonly lesson?: CircleLessonView;
  } {
    const ts = this.now();
    const res = ingestLessonOccurrence(this.data.lessons, input, ts);
    if (!res.accepted || !res.lesson) {
      return {
        accepted: false,
        ...(res.rejectReason ? { rejectReason: res.rejectReason } : {}),
        merged: false,
        triggeredPromotion: false,
      };
    }

    let finalLesson = res.lesson;
    let nextLessons = res.lessons;

    if (res.triggeredPromotion) {
      const guardFile =
        finalLesson.recommendedHardening === 'lint_ast'
          ? `oxlint-plugins/${finalLesson.id.toLowerCase()}.mjs`
          : finalLesson.recommendedHardening === 'regression_test'
            ? `test/regressions/${finalLesson.id.toLowerCase()}.test.ts`
            : 'docs/code-standards.md';
      const replay = buildReplayVerification(
        finalLesson,
        guardFile,
        `+ // Auto-generated 3-strike guard for ${finalLesson.id}\n+ // Rule: ${finalLesson.pattern}\n+ // Verified against ${finalLesson.distinctDatesCount} historical incident commits.`,
        ts,
      );
      finalLesson = { ...finalLesson, replayVerification: replay };
      nextLessons = nextLessons.map((l) => (l.id === finalLesson.id ? finalLesson : l));
    }

    this.data = { ...this.data, lessons: nextLessons };
    this.persist(['lessons']);

    if (res.triggeredPromotion) {
      const promoPayload: CirclePromotionCardPayload = {
        lessonId: finalLesson.id,
        scope: finalLesson.scope,
        pattern: finalLesson.pattern,
        distinctDatesCount: finalLesson.distinctDatesCount,
        recommendedHardening: finalLesson.recommendedHardening,
        ...(finalLesson.targetRepoKey ? { targetRepoKey: finalLesson.targetRepoKey } : {}),
        ...(finalLesson.ownerHandle ? { ownerHandle: finalLesson.ownerHandle } : {}),
        ...(finalLesson.replayVerification ? { replayVerification: finalLesson.replayVerification } : {}),
        status: finalLesson.status,
      };
      this.appendMessage({
        id: `msg-${randomUUID().slice(0, 8)}`,
        channelId: 'ch-evolution',
        kind: 'promotion_card',
        senderHandle: 'nightly-retro',
        senderName: '夜间复盘官',
        senderKind: 'cloud_bot',
        content: `三振晋升提案：${finalLesson.id} 已在 ${finalLesson.distinctDatesCount} 个不同日期复发，建议硬化为 ${finalLesson.recommendedHardening} 门禁`,
        mentions: finalLesson.ownerHandle ? [finalLesson.ownerHandle] : [],
        createdAt: ts,
        promotion: promoPayload,
        replies: [],
      });
    }

    return {
      accepted: true,
      merged: res.merged,
      triggeredPromotion: res.triggeredPromotion,
      lesson: finalLesson,
    };
  }

  /** 负责人批准三振晋升提案：标记已晋升并记录业务仓硬门禁 MR 链接。 */
  approvePromotion(params: {
    readonly lessonId: string;
    readonly hardeningKind?: CircleHardeningKind;
    readonly promotedMrUrl?: string;
    readonly actorHandle: string;
    readonly dispatchGuardTask?: boolean;
  }): CircleLessonView | undefined {
    const target = this.data.lessons.find((l) => l.id === params.lessonId);
    if (!target) return undefined;
    // 幂等：已晋升或已归档的错题不再复活/重复改写。
    if (target.status === 'promoted' || target.status === 'archived') return target;
    const repoRoute = this.data.repoRoutes.find((r) => r.repoKey === target.targetRepoKey);
    const gitlabBase = this.data.gitlabBaseUrl?.replace(/\/+$/u, '');
    const mrUrl =
      params.promotedMrUrl ??
      (gitlabBase && repoRoute
        ? `${gitlabBase}/${repoRoute.gitlabProjectPath}/-/merge_requests/new?merge_request[source_branch]=halo-guard/${target.id.toLowerCase()}`
        : undefined);

    const updated: CircleLessonView = {
      ...target,
      status: 'promoted',
      ...(params.hardeningKind ? { recommendedHardening: params.hardeningKind } : {}),
      ...(mrUrl ? { promotedMrUrl: mrUrl } : {}),
    };

    const lessons = this.data.lessons.map((l) => (l.id === target.id ? updated : l));
    const messages = this.data.messages.map((msg) => {
      if (msg.promotion?.lessonId !== target.id) return msg;
      return {
        ...msg,
        promotion: {
          ...msg.promotion,
          status: 'promoted' as const,
          recommendedHardening: updated.recommendedHardening,
          ...(mrUrl ? { promotedMrUrl: mrUrl } : {}),
        },
      };
    });

    this.data = { ...this.data, lessons, messages };
    this.persist(['lessons', 'messages']);
    return updated;
  }

  /** 晋升批准后向负责人 AI 派发真实门禁落地任务：创建守卫文件并回放验证。 */
  dispatchPromotionGuardTask(
    lessonId: string,
    actorHandle: string,
  ): readonly { readonly message: CircleMessageView; readonly task: CircleTaskView }[] {
    const lesson = this.data.lessons.find((l) => l.id === lessonId);
    if (!lesson) return [];
    const route = this.data.repoRoutes.find((r) => r.repoKey === lesson.targetRepoKey);
    const isKnownMember = (handle: string | undefined): handle is string =>
      Boolean(handle && this.data.members.some((m) => m.handle === handle));
    const ownerHandle = isKnownMember(lesson.ownerHandle)
      ? lesson.ownerHandle
      : route?.ownerHandles.find((h) => isKnownMember(h)) ?? route?.ownerHandles[0] ?? this.data.members[0]?.handle;
    if (!ownerHandle || !this.data.members.some((m) => m.handle === ownerHandle)) return [];

    const guardFile =
      lesson.replayVerification?.guardFilePath ??
      (lesson.recommendedHardening === 'lint_ast'
        ? `oxlint-plugins/${lesson.id.toLowerCase()}.mjs`
        : lesson.recommendedHardening === 'regression_test'
          ? `test/regressions/${lesson.id.toLowerCase()}.test.ts`
          : 'docs/code-standards.md');
    const content = [
      `@${ownerHandle} [三振晋升门禁落地 · ${lesson.id}]`,
      `请在业务仓创建并启用守卫文件 \`${guardFile}\`（硬化层：${lesson.recommendedHardening}），落实规则「${lesson.pattern}」；`,
      '回放历史事故提交确认旧故障被拦截，并运行完整验证确保当前构建通过，完成后回传验证结果与 MR 链接。',
    ].join(' ');

    const posted = this.postMessage({
      channelId: 'ch-evolution',
      senderHandle: actorHandle,
      senderName: actorHandle,
      senderKind: 'human',
      content,
      traceId: `tr-${randomUUID().slice(0, 8)}`,
      ...(lesson.targetRepoKey ? { repoKey: lesson.targetRepoKey } : {}),
    });
    return posted.dispatchedTasks;
  }

  archiveLesson(lessonId: string): CircleLessonView | undefined {
    let updated: CircleLessonView | undefined;
    const lessons = this.data.lessons.map((l) => {
      if (l.id !== lessonId) return l;
      updated = { ...l, status: 'archived' };
      return updated;
    });
    if (!updated) return undefined;
    this.data = { ...this.data, lessons };
    this.persist(['lessons']);
    return updated;
  }

  /** 标记巡检告警为已知并忽略指定天数，防止次日重复刷屏。 */
  ignoreAlert(alertId: string, days = 30): boolean {
    let fingerprint: string | undefined;
    const until = this.now() + days * 24 * 60 * 60 * 1000;
    const messages = this.data.messages.map((msg) => {
      if (msg.radarAlert?.id !== alertId) return msg;
      fingerprint = msg.radarAlert.fingerprint;
      return {
        ...msg,
        radarAlert: {
          ...msg.radarAlert,
          ignoredUntil: until,
        },
      };
    });
    if (!fingerprint) return false;
    const ignoredAlerts = [
      ...this.data.ignoredAlerts.filter((a) => a.fingerprint !== fingerprint),
      { fingerprint, ignoredUntil: until },
    ];
    this.data = { ...this.data, messages, ignoredAlerts };
    this.persist(['messages', 'ignored_alerts']);
    return true;
  }

  isAlertIgnored(fingerprint: string): boolean {
    const ts = this.now();
    return this.data.ignoredAlerts.some((a) => a.fingerprint === fingerprint && a.ignoredUntil > ts);
  }

  /** 发布跨仓巡检/影响雷达卡片并自动派发给对应成员 AI。 */
  publishRadarAlert(
    alert: CircleRadarAlertPayload,
    botHandle: string,
    botName: string,
  ): {
    readonly skippedIgnored: boolean;
    readonly message?: CircleMessageView;
    readonly dispatchedTasks: readonly { readonly message: CircleMessageView; readonly task: CircleTaskView }[];
  } {
    if (this.isAlertIgnored(alert.fingerprint)) {
      return { skippedIgnored: true, dispatchedTasks: [] };
    }
    const ts = this.now();
    const alertMsg = this.appendMessage({
      id: `msg-${randomUUID().slice(0, 8)}`,
      channelId: 'ch-alerts',
      kind: 'radar_card',
      senderHandle: botHandle,
      senderName: botName,
      senderKind: 'cloud_bot',
      content: `${alert.title} — ${alert.summary}`,
      mentions: alert.assignedHandles,
      createdAt: ts,
      radarAlert: alert,
      replies: [],
    });

    const dispatchedTasks: { readonly message: CircleMessageView; readonly task: CircleTaskView }[] = [];
    if (alert.assignedHandles.length > 0) {
      const mentionLine = alert.assignedHandles.map((h) => `@${h}`).join(' ');
      const prompt = `${mentionLine} [${alert.title}] ${alert.summary}${alert.filePath ? `（定位：${alert.filePath}${alert.line ? `:${alert.line}` : ''}）` : ''}`;
      const follow = this.postMessage({
        channelId: 'ch-alerts',
        senderHandle: botHandle,
        senderName: botName,
        senderKind: 'cloud_bot',
        content: prompt,
        repoKey: alert.affectedRepos[0] ?? alert.sourceRepo,
      });
      dispatchedTasks.push(...follow.dispatchedTasks);
    }

    return { skippedIgnored: false, message: alertMsg, dispatchedTasks };
  }

  /** 处理内网私有 GitLab Webhook 推送（MR 跨仓影响雷达 + CI 失败急救）。 */
  handleGitlabWebhook(
    eventHeader: string | undefined,
    body: unknown,
  ): {
    readonly handled: boolean;
    readonly dispatchedTasks: readonly { readonly message: CircleMessageView; readonly task: CircleTaskView }[];
  } {
    const parsed = parseGitlabWebhook(eventHeader, body);
    if (!parsed) return { handled: false, dispatchedTasks: [] };

    if (parsed.kind === 'merge_request' && (parsed.action === 'open' || parsed.action === 'update')) {
      const alert = analyzeCrossRepoMrImpact(parsed, this.data.repoRoutes);
      if (alert) {
        const res = this.publishRadarAlert(alert, 'mr-impact-radar', 'GitLab MR 影响雷达');
        return { handled: true, dispatchedTasks: res.dispatchedTasks };
      }
      return { handled: true, dispatchedTasks: [] };
    }

    if (parsed.kind === 'pipeline' && parsed.status === 'failed') {
      const route = this.data.repoRoutes.find(
        (r) => r.gitlabProjectPath.toLowerCase() === parsed.projectPath.toLowerCase(),
      );
      const authorMember = this.data.members.find(
        (m) => m.gitlabUsername && parsed.authorUsername && m.gitlabUsername.toLowerCase() === parsed.authorUsername.toLowerCase(),
      );
      const owners = route
        ? resolveRouteOwners(route, undefined, authorMember?.handle)
        : authorMember
          ? [authorMember.handle]
          : [];
      const failedList = parsed.failedJobs.map((j) => j.name).join(', ') || 'pipeline';
      const alert: CircleRadarAlertPayload = {
        id: `radar-${randomUUID().slice(0, 8)}`,
        fingerprint: sha256Hex(`ci:${parsed.projectPath}:${parsed.pipelineId}`).slice(0, 16),
        severity: 'high',
        sourceKind: 'ci_failure',
        title: `CI 红灯急救 · ${route?.repoKey ?? parsed.projectPath} #${parsed.pipelineId}`,
        summary: `分支 ${parsed.ref} 的流水线失败（失败 Job：${failedList}），请分析日志并在 Worktree 准备修复方案。`,
        sourceRepo: route?.repoKey ?? parsed.projectPath,
        affectedRepos: [route?.repoKey ?? parsed.projectPath],
        assignedHandles: owners,
        ...(parsed.url ? { gitlabMrUrl: parsed.url } : {}),
      };
      const res = this.publishRadarAlert(alert, 'ci-red-rescue', 'CI 红灯急救员');
      return { handled: true, dispatchedTasks: res.dispatchedTasks };
    }

    return { handled: false, dispatchedTasks: [] };
  }

  /**
   * 运行一次「夜间复盘官 Bot」（消费四路信号 + 外部注入的 GitLab MR Review 评论），发布每日唯一晨报卡片。
   */
  runNightlyRetrospective(params?: {
    readonly gitlabReviewNotes?: readonly GitlabReviewNoteInput[];
    readonly gitReworkCandidates?: readonly CandidateLessonInput[];
    readonly dateKey?: string;
  }): CircleRetroReportPayload {
    const ts = this.now();
    const dateKey = params?.dateKey ?? formatDateKey(ts);
    const reviewCandidates = extractLessonsFromGitlabReviews(params?.gitlabReviewNotes ?? []);
    const reworkCandidates = params?.gitReworkCandidates ?? [];

    // 扫描近 24h 内被门禁拦截（假绿测试 / 改动受保护文件）的任务
    const since = ts - 24 * 60 * 60 * 1000;
    const guardrailCandidates: CandidateLessonInput[] = [];
    let circleRejectCount = 0;

    for (const msg of this.data.messages) {
      if (!msg.task || msg.task.updatedAt < since) continue;
      if (msg.task.status === 'rejected') {
        circleRejectCount += 1;
      }
      const proof = msg.task.proof;
      if (proof?.redGreenStatus === 'fake_green') {
        guardrailCandidates.push({
          scope: msg.task.repoKey ?? 'cross-repo',
          pattern: '修复 Bug 新增的回归测试必须在未修复基线上明确报错，严禁提交永真假绿测试',
          triggerCondition: `在 ${msg.task.repoKey ?? '项目'} 提交 Bug 修复测试时`,
          summary: `反假绿门禁拦截 (${msg.task.id}): 测试在旧代码上未失败`,
          source: 'guardrail_block',
          dateKey,
          ...(msg.task.repoKey ? { repoKey: msg.task.repoKey } : {}),
          threadMessageId: msg.id,
          ownerHandle: msg.task.targetHandle,
        });
      }
      if (proof?.guardrailTouched && proof.touchedProtectedPaths.length > 0) {
        guardrailCandidates.push({
          scope: msg.task.repoKey ?? 'cross-repo',
          pattern: `严禁在常规业务修复中擅自修改受保护门禁文件（${proof.touchedProtectedPaths.join(', ')}）绕过校验`,
          triggerCondition: '自动修复遇到静态检查或测试门禁失败时',
          summary: `门禁防篡改拦截 (${msg.task.id}): 触碰 ${proof.touchedProtectedPaths.join(', ')}`,
          source: 'guardrail_block',
          dateKey,
          ...(msg.task.repoKey ? { repoKey: msg.task.repoKey } : {}),
          threadMessageId: msg.id,
          ownerHandle: msg.task.targetHandle,
        });
      }
    }

    const allCandidates = [...reworkCandidates, ...reviewCandidates, ...guardrailCandidates];
    const newLessonIds: string[] = [];
    const updatedLessonIds: string[] = [];
    const triggeredPromotionIds: string[] = [];

    for (const cand of allCandidates) {
      const res = this.recordLesson(cand);
      if (!res.accepted || !res.lesson) continue;
      if (res.merged) {
        if (!updatedLessonIds.includes(res.lesson.id)) updatedLessonIds.push(res.lesson.id);
      } else {
        newLessonIds.push(res.lesson.id);
      }
      if (res.triggeredPromotion) {
        triggeredPromotionIds.push(res.lesson.id);
      }
    }

    const report: CircleRetroReportPayload = {
      id: `retro-${randomUUID().slice(0, 8)}`,
      dateKey,
      generatedAt: ts,
      scannedGitReworks: reworkCandidates.length,
      scannedGitlabReviews: reviewCandidates.length,
      scannedCircleRejects: circleRejectCount,
      scannedGuardrailBlocks: guardrailCandidates.length,
      newLessonIds,
      updatedLessonIds,
      triggeredPromotionIds,
      gcArchivedIds: [],
      summary:
        allCandidates.length === 0 && circleRejectCount === 0
          ? `${dateKey} 夜间复盘完成：过去 24h 运行平稳，未发现新增返工或门禁拦截；当前错题本共 ${this.data.lessons.filter((l) => l.status !== 'archived').length} 条活跃约束。`
          : `${dateKey} 夜间复盘完成：新增 ${newLessonIds.length} 条错题、归并复发 ${updatedLessonIds.length} 条、触发三振晋升提案 ${triggeredPromotionIds.length} 条。`,
    };

    this.appendMessage({
      id: `msg-${randomUUID().slice(0, 8)}`,
      channelId: 'ch-evolution',
      kind: 'retro_report',
      senderHandle: 'nightly-retro',
      senderName: '夜间复盘官',
      senderKind: 'cloud_bot',
      content: report.summary,
      mentions: [],
      createdAt: ts,
      retroReport: report,
      replies: [],
    });

    this.setBotStatus('bot-nightly-retro', 'online', report.summary);
    return report;
  }

  /** 执行每周约束 GC 园丁并在 `#夜间进化` 播报瘦身结果。 */
  runGc(staleDays?: number): { readonly archivedIds: readonly string[]; readonly promotedRetiredIds: readonly string[] } {
    const ts = this.now();
    const gc = runConstraintGc(this.data.lessons, ts, staleDays);
    this.data = { ...this.data, lessons: gc.lessons };
    this.persist(['lessons']);

    const summary = `约束 GC 体检完成：归档沉睡错题 ${gc.archivedIds.length} 条，已硬化摘除软提示 ${gc.promotedRetiredIds.length} 条，当前保持规则库轻量无膨胀。`;
    const report: CircleRetroReportPayload = {
      id: `gc-${randomUUID().slice(0, 8)}`,
      dateKey: formatDateKey(ts),
      generatedAt: ts,
      scannedGitReworks: 0,
      scannedGitlabReviews: 0,
      scannedCircleRejects: 0,
      scannedGuardrailBlocks: 0,
      newLessonIds: [],
      updatedLessonIds: [],
      triggeredPromotionIds: [],
      gcArchivedIds: gc.archivedIds,
      summary,
    };
    this.appendMessage({
      id: `msg-${randomUUID().slice(0, 8)}`,
      channelId: 'ch-evolution',
      kind: 'retro_report',
      senderHandle: 'constraint-gc',
      senderName: '约束 GC 园丁',
      senderKind: 'cloud_bot',
      content: summary,
      mentions: [],
      createdAt: ts,
      retroReport: report,
      replies: [],
    });
    this.setBotStatus('bot-constraint-gc', 'online', summary);
    return { archivedIds: gc.archivedIds, promotedRetiredIds: gc.promotedRetiredIds };
  }

  /** 导出完整灾备包（JSON 数据 + 人类可读的 LESSONS.md）。 */
  exportBackup(): { readonly lessonsMarkdown: string; readonly json: string } {
    return {
      lessonsMarkdown: renderLessonsMarkdown(this.data.circleName, this.data.lessons),
      json: JSON.stringify(this.getSnapshot(), null, 2),
    };
  }
}
