/**
 * 多圈子 Hub 数据库注册表（`CircleHubRegistry`）：
 * - 后端只需部署一个纯粹的 `circle-hub` 服务，零必填业务环境变量；
 * - 同一份 SQLite WAL 数据库（`circles_registry` 表）按 `circle_id` 完整隔离存储 N 个项目组圈子；
 * - 支持运行期动态新建圈子、按邀请码查找圈子、按 `BOT_TOKEN` 路由外部容器、以及按圈子动态修改 GitLab 等服务端参数。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { CircleDirectoryItem } from '@harness-deck/shared';
import { CircleHubStore, type PersistedHubData } from './store.ts';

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

function loadNodeSqlite(): { DatabaseSync?: new (location: string) => SqliteDbLike } | undefined {
  try {
    if (typeof require === 'function') {
      return require('node:sqlite') as { DatabaseSync?: new (location: string) => SqliteDbLike };
    }
  } catch {
    // fallback
  }
  try {
    if (import.meta.url) {
      const req = createRequire(import.meta.url);
      return req('node:sqlite') as { DatabaseSync?: new (location: string) => SqliteDbLike };
    }
  } catch {
    // Node < 22.5
  }
  return undefined;
}

function openRegistrySqlite(dbPath: string): SqliteDbLike | undefined {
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
      CREATE TABLE IF NOT EXISTS circles_registry (
        circle_id TEXT PRIMARY KEY,
        invite_code TEXT NOT NULL,
        circle_name TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    return db;
  } catch {
    return undefined;
  }
}

export interface CreateCircleInput {
  readonly circleName: string;
  readonly inviteCode?: string;
  readonly gitlabBaseUrl?: string;
  readonly gitlabToken?: string;
  readonly gitlabWebhookSecret?: string;
  readonly maxHops?: number;
}

export interface CircleHubRegistryOptions {
  readonly dbPath: string;
  /** 可选引导圈子（仅当用户显式传入环境变量或内嵌单机体验模式时自动预创建；纯服务部署留空即可）。 */
  readonly bootstrapCircle?: CreateCircleInput;
  readonly now?: () => number;
}

export class CircleHubRegistry {
  private readonly dbPath: string;
  private readonly sqlite?: SqliteDbLike;
  private readonly now: () => number;
  private readonly stores = new Map<string, CircleHubStore>();
  private readonly rawMap = new Map<string, PersistedHubData>();
  private jsonFlushTimer?: ReturnType<typeof setTimeout>;
  private jsonDirty = false;
  private jsonWriteEpoch = 0;
  private jsonInFlight = 0;
  private jsonWriteChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options: CircleHubRegistryOptions) {
    this.dbPath = options.dbPath;
    this.now = options.now ?? (() => Date.now());
    this.sqlite = openRegistrySqlite(options.dbPath);

    this.loadAllFromDisk();

    // 若磁盘为空且调用方显式指定了引导圈子（如内嵌体验模式或旧环境变量），则自动初始化该圈子
    if (this.stores.size === 0 && options.bootstrapCircle) {
      this.createCircle(options.bootstrapCircle);
    }
  }

  get storageEngine(): 'sqlite-wal' | 'json-wal' {
    return this.sqlite ? 'sqlite-wal' : 'json-wal';
  }

  get size(): number {
    return this.stores.size;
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
    if ((!this.jsonDirty && this.jsonInFlight === 0) || this.sqlite) return;
    this.jsonDirty = false;
    this.jsonWriteEpoch += 1;
    const file = this.jsonPath();
    if (file === ':memory:') return;
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${randomUUID().slice(0, 6)}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.rawMap.values()]), 'utf8');
    renameSync(tmp, file);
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
      const file = this.jsonPath();
      if (file === ':memory:') return;
      const epoch = this.jsonWriteEpoch;
      const serialized = JSON.stringify([...this.rawMap.values()]);
      this.jsonInFlight += 1;
      this.jsonWriteChain = this.jsonWriteChain
        .then(async () => {
          if (this.closed || epoch !== this.jsonWriteEpoch) return;
          await mkdir(dirname(file), { recursive: true });
          const tmp = `${file}.${randomUUID().slice(0, 6)}.tmp`;
          await writeFile(tmp, serialized, 'utf8');
          if (this.closed || epoch !== this.jsonWriteEpoch) {
            await rm(tmp, { force: true }).catch(() => undefined);
            return;
          }
          try {
            await rename(tmp, file);
          } catch (err) {
            await rm(tmp, { force: true }).catch(() => undefined);
            throw err;
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.jsonInFlight -= 1;
        });
    }, 120);
    this.jsonFlushTimer.unref?.();
  }

  private jsonPath(): string {
    return this.dbPath === ':memory:' ? ':memory:' : `${this.dbPath}.circles.json`;
  }

  private loadAllFromDisk(): void {
    const records: PersistedHubData[] = [];
    if (this.sqlite) {
      const rows = this.sqlite
        .prepare('SELECT payload FROM circles_registry ORDER BY created_at ASC')
        .all();
      for (const row of rows) {
        try {
          records.push(JSON.parse(String(row.payload)) as PersistedHubData);
        } catch {
          // ignore malformed row
        }
      }
    } else {
      const file = this.jsonPath();
      if (file !== ':memory:' && existsSync(file)) {
        try {
          const parsed = JSON.parse(readFileSync(file, 'utf8')) as PersistedHubData[];
          if (Array.isArray(parsed)) records.push(...parsed);
        } catch {
          // ignore
        }
      }
    }

    for (const data of records) {
      this.rawMap.set(data.circleId, data);
      this.attachStore(data.circleId, data);
    }
  }

  private persistRecord(data: PersistedHubData): void {
    this.rawMap.set(data.circleId, data);
    if (this.sqlite) {
      this.sqlite
        .prepare(
          'INSERT OR REPLACE INTO circles_registry (circle_id, invite_code, circle_name, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          data.circleId,
          data.inviteCode,
          data.circleName,
          JSON.stringify(data),
          data.createdAt,
          data.updatedAt,
        );
      return;
    }

    const file = this.jsonPath();
    if (file === ':memory:') return;
    this.scheduleJsonFlush();
  }

  private attachStore(circleId: string, initial?: PersistedHubData, createOpts?: CreateCircleInput): CircleHubStore {
    const store = new CircleHubStore({
      dbPath: ':memory:',
      circleId,
      ...(createOpts?.circleName ? { circleName: createOpts.circleName } : {}),
      ...(createOpts?.inviteCode ? { inviteCode: createOpts.inviteCode } : {}),
      ...(createOpts?.maxHops ? { maxHops: createOpts.maxHops } : {}),
      ...(createOpts?.gitlabBaseUrl ? { gitlabBaseUrl: createOpts.gitlabBaseUrl } : {}),
      ...(createOpts?.gitlabToken ? { gitlabToken: createOpts.gitlabToken } : {}),
      ...(createOpts?.gitlabWebhookSecret ? { gitlabWebhookSecret: createOpts.gitlabWebhookSecret } : {}),
      now: this.now,
      persistenceAdapter: {
        engine: this.storageEngine,
        load: () => initial,
        save: (nextData) => this.persistRecord(nextData),
      },
    });
    this.stores.set(store.circleId, store);
    return store;
  }

  /** 动态新建一个圈子（自动校验邀请码唯一性，留空自动生成随机易读邀请码）。 */
  createCircle(input: CreateCircleInput): CircleHubStore {
    const cleanName = input.circleName.trim();
    if (!cleanName) {
      throw new Error('圈子名称不能为空');
    }

    let code = input.inviteCode?.trim();
    if (!code) {
      code = `circle-${randomBytes(4).toString('hex')}`;
    }
    if (this.findByInviteCode(code)) {
      throw new Error('该邀请码已被其他圈子使用，请更换邀请码');
    }

    const circleId = `circle-${randomUUID().slice(0, 8)}`;
    return this.attachStore(circleId, undefined, { ...input, circleName: cleanName, inviteCode: code });
  }

  findById(circleId: string): CircleHubStore | undefined {
    return this.stores.get(circleId);
  }

  findByInviteCode(inviteCode: string): CircleHubStore | undefined {
    const clean = inviteCode.trim();
    if (!clean) return undefined;
    for (const store of this.stores.values()) {
      if (store.validateInviteCode(clean)) return store;
    }
    return undefined;
  }

  findByBotToken(rawToken: string): { readonly store: CircleHubStore; readonly botId: string; readonly handle: string } | undefined {
    for (const store of this.stores.values()) {
      const hit = store.verifyBotToken(rawToken);
      if (hit) return { store, ...hit };
    }
    return undefined;
  }

  /** 返回首个可用圈子（用于兼容旧单圈子 Webhook/调用场景）。 */
  getDefaultStore(): CircleHubStore | undefined {
    return this.stores.values().next().value;
  }

  /** 返回当前所有圈子 Store（供服务端定时 Cron 调度器遍历）。 */
  listStores(): readonly CircleHubStore[] {
    return [...this.stores.values()];
  }

  /** 返回公开脱敏的圈子目录列表（不含邀请码与任何密钥）。 */
  listDirectory(): readonly CircleDirectoryItem[] {
    const items: CircleDirectoryItem[] = [];
    for (const store of this.stores.values()) {
      const snap = store.getSnapshot();
      items.push({
        circleId: store.circleId,
        circleName: store.circleName,
        memberCount: snap.members.length,
        botCount: snap.bots.filter((b) => b.enabled).length,
        createdAt: store.createdAt,
      });
    }
    return items.sort((a, b) => a.createdAt - b.createdAt);
  }

  /** 检查更改邀请码时是否与同 Hub 其他圈子冲突。 */
  isInviteCodeTakenByOther(circleId: string, nextCode: string): boolean {
    const clean = nextCode.trim();
    for (const store of this.stores.values()) {
      if (store.circleId !== circleId && store.validateInviteCode(clean)) {
        return true;
      }
    }
    return false;
  }
}
