/**
 * 跨设备零知识加密配置同步服务（依托 Halo 现有 `RemoteStorageAdapter`：WebDAV / GCS / Google Drive）。
 *
 * 安全设计：
 * - 端侧使用 `scrypt`（N=16384, r=8, p=1）从用户口令派生 256-bit 密钥，并用 `AES-256-GCM` + AAD 认证加密；
 * - 远端仅存储密文信封（`halo-config-sync` v1）与密文 SHA-256 校验和，云端无法窥视配置或密钥；
 * - 当 `includesSecrets === false` 时强制剥离全部敏感凭据（`providerSecrets`、`accountSecrets`、`privacyHmacKey`）。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type {
  AccountAutomationConfig,
  AccountConfig,
  BackendChannelBinding,
  ConfigSyncConfig,
  McpServerConfig,
  PrivacyMaskingConfig,
  ProviderConfig,
  UsageBudgetConfig,
} from '@harness-deck/shared';
import type { RemoteStorageAdapter } from './RemoteStorageClient.ts';
import { atomicWriteFileWithRetry, withFileLock } from './localSharedSync.ts';

export const CONFIG_SYNC_STORAGE_KEY = 'harnessDeck.configSync';
export const CONFIG_SYNC_STATE_STORAGE_KEY = 'harnessDeck.configSync.syncState';
export const CONFIG_SYNC_PASSPHRASE_SECRET_KEY = 'harnessDeck.configSync.passphrase';
export const DEFAULT_CONFIG_SYNC_FILE = 'halo-sync-bundle.enc.json';
export const CONFIG_SYNC_BUNDLE_VERSION = 1;
/** 内置本机共享目录同步目标 ID（VS Code ↔ 桌面端免云盘零知识加密实时同步）。 */
export const LOCAL_SHARED_SYNC_STORAGE_ID = '__local_shared__';
const MAX_TOMBSTONES_PER_COLLECTION = 500;

const CONFIG_SYNC_ENVELOPE_FORMAT = 'halo-config-sync';
const CONFIG_SYNC_AAD = 'halo-config-sync-v1';
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LEN = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MAX_AUTO_SYNC_INTERVAL_MIN = 10_080;

const DECRYPT_FAILURE_MESSAGE = 'Incorrect sync passphrase or corrupted backup';

export const DEFAULT_CONFIG_SYNC_CONFIG: ConfigSyncConfig = {
  enabled: false,
  remoteFileName: DEFAULT_CONFIG_SYNC_FILE,
  includeSecrets: false,
  autoSyncIntervalMin: 0,
};

export interface HaloSyncAccountSecret {
  readonly apiKey?: string;
  readonly usageCookie?: string;
  readonly slotRaw?: string;
}

export type HaloSyncAccountSecretField = keyof HaloSyncAccountSecret;

export type HaloSyncScalarField =
  | 'accountAutomation'
  | 'privacyMasking'
  | 'privacyHmacKey'
  | 'usageBudget'
  | 'streamContinuationEnabled'
  | 'protocolGatewayEnabled';

/** 各配置集合的逻辑删除记录（Tombstone）：记录条目被删除的毫秒时间戳，防止双向合并时已删除项复活。 */
export interface HaloSyncTombstones {
  readonly providers?: Readonly<Record<string, number>>;
  readonly providerSecrets?: Readonly<Record<string, number>>;
  readonly providerPoolSecrets?: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly accounts?: Readonly<Record<string, number>>;
  readonly accountSecrets?: Readonly<Record<string, Readonly<Partial<Record<HaloSyncAccountSecretField, number>>>>>;
  readonly backendChannels?: Readonly<Record<string, number>>;
  readonly mcpServers?: Readonly<Record<string, number>>;
  readonly privacyCustomTerms?: Readonly<Record<string, number>>;
  readonly privacyNeverMask?: Readonly<Record<string, number>>;
}

/** 各配置条目的最近修改时间戳，与 `tombstones` 共同构成 LWW-Element-Set 合并语义。 */
export interface HaloSyncItemTimestamps {
  readonly providers?: Readonly<Record<string, number>>;
  readonly providerSecrets?: Readonly<Record<string, number>>;
  readonly providerPoolSecrets?: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly accounts?: Readonly<Record<string, number>>;
  readonly accountSecrets?: Readonly<Record<string, Readonly<Partial<Record<HaloSyncAccountSecretField, number>>>>>;
  readonly backendChannels?: Readonly<Record<string, number>>;
  readonly mcpServers?: Readonly<Record<string, number>>;
  readonly privacyCustomTerms?: Readonly<Record<string, number>>;
  readonly privacyNeverMask?: Readonly<Record<string, number>>;
  readonly scalars?: Readonly<Partial<Record<HaloSyncScalarField, number>>>;
}

export interface HaloSyncPayload {
  readonly version: 1;
  readonly exportedAt: number;
  readonly includesSecrets: boolean;
  readonly providers?: readonly ProviderConfig[];
  readonly providerSecrets?: Readonly<Record<string, string>>;
  readonly providerPoolSecrets?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly accounts?: readonly AccountConfig[];
  readonly accountSecrets?: Readonly<Record<string, HaloSyncAccountSecret>>;
  readonly backendChannels?: Readonly<Record<string, BackendChannelBinding>>;
  readonly accountAutomation?: AccountAutomationConfig;
  readonly privacyMasking?: PrivacyMaskingConfig;
  readonly privacyHmacKey?: string;
  readonly usageBudget?: UsageBudgetConfig;
  readonly mcpServers?: readonly McpServerConfig[];
  readonly streamContinuationEnabled?: boolean;
  readonly protocolGatewayEnabled?: boolean;
  readonly tombstones?: HaloSyncTombstones;
  readonly itemTimestamps?: HaloSyncItemTimestamps;
}

export interface SyncBaselineEntry {
  readonly hash: string;
  readonly updatedAt: number;
}

/**
 * 持久化于单端本地 `globalState` 的加密同步基线（仅保存内容哈希与时间戳，绝不保存明文密钥）：
 * - 用于精准识别本端自上次同步以来的新增、编辑与删除，生成 LWW 时间戳与 tombstone；
 * - 按 `targetKey`（`${storageId}:${remoteFileName}`）隔离，切换存储目标时不会误产删除记录。
 */
export interface LocalConfigSyncState {
  readonly version: 1;
  readonly targetKey: string;
  readonly lastSyncedEnvelopeSha256?: string;
  readonly initialized: boolean;
  readonly providers: Readonly<Record<string, SyncBaselineEntry>>;
  readonly providerSecrets: Readonly<Record<string, SyncBaselineEntry>>;
  readonly providerPoolSecrets: Readonly<Record<string, Readonly<Record<string, SyncBaselineEntry>>>>;
  readonly accounts: Readonly<Record<string, SyncBaselineEntry>>;
  readonly accountSecrets: Readonly<
    Record<string, Readonly<Partial<Record<HaloSyncAccountSecretField, SyncBaselineEntry>>>>
  >;
  readonly backendChannels: Readonly<Record<string, SyncBaselineEntry>>;
  readonly mcpServers: Readonly<Record<string, SyncBaselineEntry>>;
  readonly privacyCustomTerms: Readonly<Record<string, number>>;
  readonly privacyNeverMask: Readonly<Record<string, number>>;
  readonly scalars: Readonly<Partial<Record<HaloSyncScalarField, SyncBaselineEntry>>>;
  readonly tombstones: HaloSyncTombstones;
}

export interface SyncKdfParams {
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly keyLen: number;
}

export interface EncryptedSyncEnvelope {
  readonly format: 'halo-config-sync';
  readonly version: 1;
  readonly kdf: 'scrypt';
  readonly kdfParams: SyncKdfParams;
  readonly cipher: 'aes-256-gcm';
  readonly salt: string;
  readonly iv: string;
  readonly authTag: string;
  readonly ciphertext: string;
  readonly sha256: string;
  readonly updatedAt: number;
  readonly includesSecrets: boolean;
}

function sanitizeSyncFileName(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_CONFIG_SYNC_FILE;
  const trimmed = raw.trim().replace(/\\/gu, '/');
  const leaf = trimmed.split('/').filter(Boolean).pop()?.trim() ?? '';
  if (!leaf || leaf === '.' || leaf === '..') return DEFAULT_CONFIG_SYNC_FILE;
  const cleaned = leaf.replace(/[\0\r\n]/gu, '').slice(0, 200);
  return cleaned || DEFAULT_CONFIG_SYNC_FILE;
}

function cleanOptionalString(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().slice(0, maxLen);
  return trimmed || undefined;
}

/** 解析并清洗持久化的 `ConfigSyncConfig` 配置，缺省字段回落至安全默认值。 */
export function parseConfigSyncConfig(raw: unknown): ConfigSyncConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_CONFIG_SYNC_CONFIG };
  }
  const rec = raw as Record<string, unknown>;
  const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : DEFAULT_CONFIG_SYNC_CONFIG.enabled;
  const storageId = cleanOptionalString(rec.storageId, 120);
  const remoteFileName = sanitizeSyncFileName(rec.remoteFileName);
  const includeSecrets =
    typeof rec.includeSecrets === 'boolean' ? rec.includeSecrets : DEFAULT_CONFIG_SYNC_CONFIG.includeSecrets;
  const rawInterval = rec.autoSyncIntervalMin;
  const autoSyncIntervalMin =
    typeof rawInterval === 'number' && Number.isFinite(rawInterval)
      ? Math.max(0, Math.min(MAX_AUTO_SYNC_INTERVAL_MIN, Math.round(rawInterval)))
      : DEFAULT_CONFIG_SYNC_CONFIG.autoSyncIntervalMin;
  const hasPassphrase = typeof rec.hasPassphrase === 'boolean' ? rec.hasPassphrase : undefined;
  const lastSyncAt = typeof rec.lastSyncAt === 'number' && Number.isFinite(rec.lastSyncAt) ? rec.lastSyncAt : undefined;
  const lastSyncAction =
    rec.lastSyncAction === 'push' || rec.lastSyncAction === 'pull' ? rec.lastSyncAction : undefined;
  const lastSyncOk = typeof rec.lastSyncOk === 'boolean' ? rec.lastSyncOk : undefined;
  const lastSyncMessage = cleanOptionalString(rec.lastSyncMessage, 500);

  return {
    enabled,
    ...(storageId ? { storageId } : {}),
    remoteFileName,
    includeSecrets,
    autoSyncIntervalMin,
    ...(hasPassphrase !== undefined ? { hasPassphrase } : {}),
    ...(lastSyncAt !== undefined ? { lastSyncAt } : {}),
    ...(lastSyncAction ? { lastSyncAction } : {}),
    ...(lastSyncOk !== undefined ? { lastSyncOk } : {}),
    ...(lastSyncMessage ? { lastSyncMessage } : {}),
  };
}

function stripSecretTombstones(tombstones: HaloSyncTombstones | undefined): HaloSyncTombstones | undefined {
  if (!tombstones) return undefined;
  const {
    providerSecrets: _ps,
    providerPoolSecrets: _pps,
    accountSecrets: _as,
    ...rest
  } = tombstones;
  const pruned = compactTombstones(rest);
  return pruned;
}

function stripSecretItemTimestamps(
  timestamps: HaloSyncItemTimestamps | undefined,
): HaloSyncItemTimestamps | undefined {
  if (!timestamps) return undefined;
  const {
    providerSecrets: _ps,
    providerPoolSecrets: _pps,
    accountSecrets: _as,
    scalars,
    ...rest
  } = timestamps;
  let nextScalars: Partial<Record<HaloSyncScalarField, number>> | undefined;
  if (scalars) {
    const { privacyHmacKey: _hmac, ...restScalars } = scalars;
    if (Object.keys(restScalars).length > 0) nextScalars = restScalars;
  }
  return compactItemTimestamps({
    ...rest,
    ...(nextScalars ? { scalars: nextScalars } : {}),
  });
}

/** 当 `includesSecrets` 为 `false` 时剥离全部敏感凭据字段，确保密文包中绝不携带明文密钥。 */
export function stripSecretsFromSyncPayload(payload: HaloSyncPayload): HaloSyncPayload {
  const {
    providerSecrets: _providerSecrets,
    providerPoolSecrets: _providerPoolSecrets,
    accountSecrets: _accountSecrets,
    privacyHmacKey: _privacyHmacKey,
    tombstones,
    itemTimestamps,
    ...rest
  } = payload;
  const cleanedTombstones = stripSecretTombstones(tombstones);
  const cleanedTimestamps = stripSecretItemTimestamps(itemTimestamps);
  return {
    ...rest,
    version: CONFIG_SYNC_BUNDLE_VERSION,
    includesSecrets: false,
    ...(cleanedTombstones ? { tombstones: cleanedTombstones } : {}),
    ...(cleanedTimestamps ? { itemTimestamps: cleanedTimestamps } : {}),
  };
}

function normalizePayloadForStorage(payload: HaloSyncPayload): HaloSyncPayload {
  if (!payload.includesSecrets) {
    return stripSecretsFromSyncPayload(payload);
  }
  return {
    ...payload,
    version: CONFIG_SYNC_BUNDLE_VERSION,
    includesSecrets: true,
  };
}

function assertNonEmptyPassphrase(passphrase: string): void {
  if (typeof passphrase !== 'string' || passphrase.trim().length === 0) {
    throw new Error('Sync passphrase must not be empty');
  }
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

function decodeBase64Strict(raw: unknown): Buffer | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(raw) || raw.length % 4 !== 0) return undefined;
  return Buffer.from(raw, 'base64');
}

function scryptAsync(
  passphrase: string,
  salt: Buffer,
  keyLen: number,
  options: { readonly N: number; readonly r: number; readonly p: number; readonly maxmem?: number },
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(passphrase, salt, keyLen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

function finishEncryptBundle(
  normalized: HaloSyncPayload,
  salt: Buffer,
  iv: Buffer,
  kdfParams: SyncKdfParams,
  key: Buffer,
): EncryptedSyncEnvelope {
  const plaintext = Buffer.from(JSON.stringify(normalized), 'utf8');
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(CONFIG_SYNC_AAD, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const sha256 = createHash('sha256').update(ciphertext).digest('hex');

  return {
    format: CONFIG_SYNC_ENVELOPE_FORMAT,
    version: CONFIG_SYNC_BUNDLE_VERSION,
    kdf: 'scrypt',
    kdfParams,
    cipher: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    sha256,
    updatedAt: normalized.exportedAt,
    includesSecrets: normalized.includesSecrets,
  };
}

/** 使用 `scrypt` + `AES-256-GCM`（含 AAD）将同步负载零知识加密为可上传信封。 */
export function encryptSyncBundle(payload: HaloSyncPayload, passphrase: string): EncryptedSyncEnvelope {
  assertNonEmptyPassphrase(passphrase);

  const normalized = normalizePayloadForStorage(payload);
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const kdfParams: SyncKdfParams = {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    keyLen: SCRYPT_KEY_LEN,
  };

  const key = scryptSync(passphrase, salt, kdfParams.keyLen, {
    N: kdfParams.N,
    r: kdfParams.r,
    p: kdfParams.p,
  });

  return finishEncryptBundle(normalized, salt, iv, kdfParams, key);
}

/** 异步非阻塞版本：将 `scrypt` 密钥派生卸载到 libuv 线程池，避免阻塞宿主事件循环。 */
export async function encryptSyncBundleAsync(
  payload: HaloSyncPayload,
  passphrase: string,
): Promise<EncryptedSyncEnvelope> {
  assertNonEmptyPassphrase(passphrase);

  const normalized = normalizePayloadForStorage(payload);
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const kdfParams: SyncKdfParams = {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    keyLen: SCRYPT_KEY_LEN,
  };

  const key = await scryptAsync(passphrase, salt, kdfParams.keyLen, {
    N: kdfParams.N,
    r: kdfParams.r,
    p: kdfParams.p,
  });

  return finishEncryptBundle(normalized, salt, iv, kdfParams, key);
}

interface ParsedEnvelopeForDecrypt {
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly keyLen: number;
  readonly salt: Buffer;
  readonly iv: Buffer;
  readonly authTag: Buffer;
  readonly ciphertext: Buffer;
}

function parseEnvelopeForDecrypt(envelopeRaw: string | Buffer): ParsedEnvelopeForDecrypt {
  let parsed: unknown;
  try {
    const rawText = Buffer.isBuffer(envelopeRaw) ? envelopeRaw.toString('utf8') : envelopeRaw;
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(DECRYPT_FAILURE_MESSAGE);
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error(DECRYPT_FAILURE_MESSAGE);
  }
  const env = parsed as Record<string, unknown>;
  if (
    env.format !== CONFIG_SYNC_ENVELOPE_FORMAT ||
    env.version !== CONFIG_SYNC_BUNDLE_VERSION ||
    env.kdf !== 'scrypt' ||
    env.cipher !== 'aes-256-gcm' ||
    !env.kdfParams ||
    typeof env.kdfParams !== 'object'
  ) {
    throw new Error(DECRYPT_FAILURE_MESSAGE);
  }

  const kdf = env.kdfParams as Record<string, unknown>;
  const N = typeof kdf.N === 'number' ? kdf.N : NaN;
  const r = typeof kdf.r === 'number' ? kdf.r : NaN;
  const p = typeof kdf.p === 'number' ? kdf.p : NaN;
  const keyLen = typeof kdf.keyLen === 'number' ? kdf.keyLen : SCRYPT_KEY_LEN;
  if (
    !isPowerOfTwo(N) ||
    N < 1_024 ||
    N > 131_072 ||
    !Number.isInteger(r) ||
    r < 1 ||
    r > 32 ||
    !Number.isInteger(p) ||
    p < 1 ||
    p > 16 ||
    keyLen !== SCRYPT_KEY_LEN
  ) {
    throw new Error(DECRYPT_FAILURE_MESSAGE);
  }

  const salt = decodeBase64Strict(env.salt);
  const iv = decodeBase64Strict(env.iv);
  const authTag = decodeBase64Strict(env.authTag);
  const ciphertext = decodeBase64Strict(env.ciphertext);
  if (
    !salt ||
    salt.byteLength < SALT_BYTES ||
    !iv ||
    iv.byteLength !== IV_BYTES ||
    !authTag ||
    authTag.byteLength !== AUTH_TAG_BYTES ||
    !ciphertext
  ) {
    throw new Error(DECRYPT_FAILURE_MESSAGE);
  }

  if (typeof env.sha256 === 'string') {
    const expectedHash = createHash('sha256').update(ciphertext).digest('hex');
    const actualBuf = Buffer.from(env.sha256, 'utf8');
    const expectedBuf = Buffer.from(expectedHash, 'utf8');
    if (actualBuf.byteLength !== expectedBuf.byteLength || !timingSafeEqual(actualBuf, expectedBuf)) {
      throw new Error(DECRYPT_FAILURE_MESSAGE);
    }
  }

  return { N, r, p, keyLen, salt, iv, authTag, ciphertext };
}

function finishDecryptBundle(parsed: ParsedEnvelopeForDecrypt, key: Buffer): HaloSyncPayload {
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, parsed.iv);
    decipher.setAAD(Buffer.from(CONFIG_SYNC_AAD, 'utf8'));
    decipher.setAuthTag(parsed.authTag);
    plaintext = Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]);
  } catch {
    throw new Error(DECRYPT_FAILURE_MESSAGE);
  }

  let payloadRaw: unknown;
  try {
    payloadRaw = JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw new Error(DECRYPT_FAILURE_MESSAGE);
  }

  if (!payloadRaw || typeof payloadRaw !== 'object') {
    throw new Error(DECRYPT_FAILURE_MESSAGE);
  }
  const rec = payloadRaw as Record<string, unknown>;
  if (rec.version !== CONFIG_SYNC_BUNDLE_VERSION || typeof rec.exportedAt !== 'number') {
    throw new Error(DECRYPT_FAILURE_MESSAGE);
  }

  const payload = payloadRaw as HaloSyncPayload;
  return normalizePayloadForStorage(payload);
}

/** 校验并解密远端加密信封；口令错误、密文被篡改或格式损坏时抛出清晰错误。 */
export function decryptSyncBundle(envelopeRaw: string | Buffer, passphrase: string): HaloSyncPayload {
  assertNonEmptyPassphrase(passphrase);
  const parsed = parseEnvelopeForDecrypt(envelopeRaw);
  let key: Buffer;
  try {
    key = scryptSync(passphrase, parsed.salt, parsed.keyLen, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: Math.max(32 * 1024 * 1024, 256 * parsed.N * parsed.r),
    });
  } catch {
    throw new Error(DECRYPT_FAILURE_MESSAGE);
  }
  return finishDecryptBundle(parsed, key);
}

/** 异步非阻塞版本：使用 `scrypt` 线程池解密远端加密信封。 */
export async function decryptSyncBundleAsync(
  envelopeRaw: string | Buffer,
  passphrase: string,
): Promise<HaloSyncPayload> {
  assertNonEmptyPassphrase(passphrase);
  const parsed = parseEnvelopeForDecrypt(envelopeRaw);
  let key: Buffer;
  try {
    key = await scryptAsync(passphrase, parsed.salt, parsed.keyLen, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: Math.max(32 * 1024 * 1024, 256 * parsed.N * parsed.r),
    });
  } catch {
    throw new Error(DECRYPT_FAILURE_MESSAGE);
  }
  return finishDecryptBundle(parsed, key);
}

const ACCOUNT_SECRET_FIELDS: readonly HaloSyncAccountSecretField[] = ['apiKey', 'usageCookie', 'slotRaw'];

function isValidTs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function pruneTimestampMap(
  map: Readonly<Record<string, number>> | undefined,
  maxEntries = MAX_TOMBSTONES_PER_COLLECTION,
): Record<string, number> | undefined {
  if (!map) return undefined;
  const entries = Object.entries(map).filter(([, ts]) => isValidTs(ts));
  if (entries.length === 0) return undefined;
  if (entries.length > maxEntries) {
    entries.sort((a, b) => b[1] - a[1]);
    entries.length = maxEntries;
  }
  const out: Record<string, number> = {};
  for (const [k, ts] of entries) out[k] = ts;
  return out;
}

function pruneNestedTimestampMap(
  map: Readonly<Record<string, Readonly<Record<string, number>>>> | undefined,
): Record<string, Record<string, number>> | undefined {
  if (!map) return undefined;
  const flat: Array<{ readonly outer: string; readonly inner: string; readonly ts: number }> = [];
  for (const [outer, innerMap] of Object.entries(map)) {
    if (!innerMap || typeof innerMap !== 'object') continue;
    for (const [inner, ts] of Object.entries(innerMap)) {
      if (isValidTs(ts)) flat.push({ outer, inner, ts });
    }
  }
  if (flat.length === 0) return undefined;
  if (flat.length > MAX_TOMBSTONES_PER_COLLECTION) {
    flat.sort((a, b) => b.ts - a.ts);
    flat.length = MAX_TOMBSTONES_PER_COLLECTION;
  }
  const out: Record<string, Record<string, number>> = {};
  for (const item of flat) {
    const bucket = out[item.outer] ?? (out[item.outer] = {});
    bucket[item.inner] = item.ts;
  }
  return out;
}

function pruneAccountSecretTimestampMap(
  map: Readonly<Record<string, Readonly<Partial<Record<HaloSyncAccountSecretField, number>>>>> | undefined,
): Record<string, Partial<Record<HaloSyncAccountSecretField, number>>> | undefined {
  if (!map) return undefined;
  const flat: Array<{ readonly id: string; readonly field: HaloSyncAccountSecretField; readonly ts: number }> = [];
  for (const [id, fields] of Object.entries(map)) {
    if (!fields || typeof fields !== 'object') continue;
    for (const field of ACCOUNT_SECRET_FIELDS) {
      const ts = fields[field];
      if (isValidTs(ts)) flat.push({ id, field, ts });
    }
  }
  if (flat.length === 0) return undefined;
  if (flat.length > MAX_TOMBSTONES_PER_COLLECTION) {
    flat.sort((a, b) => b.ts - a.ts);
    flat.length = MAX_TOMBSTONES_PER_COLLECTION;
  }
  const out: Record<string, Partial<Record<HaloSyncAccountSecretField, number>>> = {};
  for (const item of flat) {
    const bucket = out[item.id] ?? (out[item.id] = {});
    bucket[item.field] = item.ts;
  }
  return out;
}

function compactTombstones(raw: HaloSyncTombstones | undefined): HaloSyncTombstones | undefined {
  if (!raw) return undefined;
  const providers = pruneTimestampMap(raw.providers);
  const providerSecrets = pruneTimestampMap(raw.providerSecrets);
  const providerPoolSecrets = pruneNestedTimestampMap(raw.providerPoolSecrets);
  const accounts = pruneTimestampMap(raw.accounts);
  const accountSecrets = pruneAccountSecretTimestampMap(raw.accountSecrets);
  const backendChannels = pruneTimestampMap(raw.backendChannels);
  const mcpServers = pruneTimestampMap(raw.mcpServers);
  const privacyCustomTerms = pruneTimestampMap(raw.privacyCustomTerms);
  const privacyNeverMask = pruneTimestampMap(raw.privacyNeverMask);
  if (
    !providers &&
    !providerSecrets &&
    !providerPoolSecrets &&
    !accounts &&
    !accountSecrets &&
    !backendChannels &&
    !mcpServers &&
    !privacyCustomTerms &&
    !privacyNeverMask
  ) {
    return undefined;
  }
  return {
    ...(providers ? { providers } : {}),
    ...(providerSecrets ? { providerSecrets } : {}),
    ...(providerPoolSecrets ? { providerPoolSecrets } : {}),
    ...(accounts ? { accounts } : {}),
    ...(accountSecrets ? { accountSecrets } : {}),
    ...(backendChannels ? { backendChannels } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(privacyCustomTerms ? { privacyCustomTerms } : {}),
    ...(privacyNeverMask ? { privacyNeverMask } : {}),
  };
}

function compactItemTimestamps(raw: HaloSyncItemTimestamps | undefined): HaloSyncItemTimestamps | undefined {
  if (!raw) return undefined;
  const providers = pruneTimestampMap(raw.providers, Number.MAX_SAFE_INTEGER);
  const providerSecrets = pruneTimestampMap(raw.providerSecrets, Number.MAX_SAFE_INTEGER);
  const providerPoolSecrets = pruneNestedTimestampMap(raw.providerPoolSecrets);
  const accounts = pruneTimestampMap(raw.accounts, Number.MAX_SAFE_INTEGER);
  const accountSecrets = pruneAccountSecretTimestampMap(raw.accountSecrets);
  const backendChannels = pruneTimestampMap(raw.backendChannels, Number.MAX_SAFE_INTEGER);
  const mcpServers = pruneTimestampMap(raw.mcpServers, Number.MAX_SAFE_INTEGER);
  const privacyCustomTerms = pruneTimestampMap(raw.privacyCustomTerms, Number.MAX_SAFE_INTEGER);
  const privacyNeverMask = pruneTimestampMap(raw.privacyNeverMask, Number.MAX_SAFE_INTEGER);
  let scalars: Partial<Record<HaloSyncScalarField, number>> | undefined;
  if (raw.scalars) {
    const out: Partial<Record<HaloSyncScalarField, number>> = {};
    for (const [k, ts] of Object.entries(raw.scalars)) {
      if (isValidTs(ts)) out[k as HaloSyncScalarField] = ts;
    }
    if (Object.keys(out).length > 0) scalars = out;
  }
  if (
    !providers &&
    !providerSecrets &&
    !providerPoolSecrets &&
    !accounts &&
    !accountSecrets &&
    !backendChannels &&
    !mcpServers &&
    !privacyCustomTerms &&
    !privacyNeverMask &&
    !scalars
  ) {
    return undefined;
  }
  return {
    ...(providers ? { providers } : {}),
    ...(providerSecrets ? { providerSecrets } : {}),
    ...(providerPoolSecrets ? { providerPoolSecrets } : {}),
    ...(accounts ? { accounts } : {}),
    ...(accountSecrets ? { accountSecrets } : {}),
    ...(backendChannels ? { backendChannels } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(privacyCustomTerms ? { privacyCustomTerms } : {}),
    ...(privacyNeverMask ? { privacyNeverMask } : {}),
    ...(scalars ? { scalars } : {}),
  };
}

function mergeTimestampMaps(
  a: Readonly<Record<string, number>> | undefined,
  b: Readonly<Record<string, number>> | undefined,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const src of [a, b]) {
    if (!src) continue;
    for (const [k, ts] of Object.entries(src)) {
      if (!isValidTs(ts)) continue;
      const prev = out[k];
      if (prev === undefined || ts > prev) out[k] = ts;
    }
  }
  return out;
}

function mergeByIdWithTombstones<T extends { readonly id: string }>(
  local: readonly T[] | undefined,
  remote: readonly T[] | undefined,
  localTs: Readonly<Record<string, number>> | undefined,
  remoteTs: Readonly<Record<string, number>> | undefined,
  localTombs: Readonly<Record<string, number>> | undefined,
  remoteTombs: Readonly<Record<string, number>> | undefined,
): {
  readonly items: T[] | undefined;
  readonly timestamps: Record<string, number> | undefined;
  readonly tombstones: Record<string, number> | undefined;
} {
  const combinedTombs = mergeTimestampMaps(localTombs, remoteTombs);
  if (local === undefined && remote === undefined) {
    return {
      items: undefined,
      timestamps: undefined,
      tombstones: pruneTimestampMap(combinedTombs),
    };
  }
  const localMap = new Map<string, T>();
  const remoteMap = new Map<string, T>();
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const item of local ?? []) {
    localMap.set(item.id, item);
    if (!seen.has(item.id)) {
      seen.add(item.id);
      orderedIds.push(item.id);
    }
  }
  for (const item of remote ?? []) {
    remoteMap.set(item.id, item);
    if (!seen.has(item.id)) {
      seen.add(item.id);
      orderedIds.push(item.id);
    }
  }

  const outItems: T[] = [];
  const outTs: Record<string, number> = {};
  const outTombs: Record<string, number> = { ...combinedTombs };

  for (const id of orderedIds) {
    const lItem = localMap.get(id);
    const rItem = remoteMap.get(id);
    const lTime = isValidTs(localTs?.[id]) ? localTs![id]! : 0;
    const rTime = isValidTs(remoteTs?.[id]) ? remoteTs![id]! : 0;

    let winner: T;
    let winTs: number;
    if (lItem !== undefined && rItem !== undefined) {
      if (rTime >= lTime) {
        winner = rItem;
        winTs = rTime;
      } else {
        winner = lItem;
        winTs = lTime;
      }
    } else if (rItem !== undefined) {
      winner = rItem;
      winTs = rTime;
    } else {
      winner = lItem!;
      winTs = lTime;
    }

    const delTs = outTombs[id];
    if (delTs !== undefined && delTs >= winTs) {
      continue;
    }
    if (delTs !== undefined && winTs > delTs) {
      delete outTombs[id];
    }
    outItems.push(winner);
    if (winTs > 0) outTs[id] = winTs;
  }

  return {
    items: outItems,
    timestamps: Object.keys(outTs).length > 0 ? outTs : undefined,
    tombstones: pruneTimestampMap(outTombs),
  };
}

function mergeRecordWithTombstones<V>(
  local: Readonly<Record<string, V>> | undefined,
  remote: Readonly<Record<string, V>> | undefined,
  localTs: Readonly<Record<string, number>> | undefined,
  remoteTs: Readonly<Record<string, number>> | undefined,
  localTombs: Readonly<Record<string, number>> | undefined,
  remoteTombs: Readonly<Record<string, number>> | undefined,
  options?: {
    readonly parentTombs?: Readonly<Record<string, number>>;
    readonly omitWhenEmpty?: boolean;
  },
): {
  readonly record: Record<string, V> | undefined;
  readonly timestamps: Record<string, number> | undefined;
  readonly tombstones: Record<string, number> | undefined;
} {
  const combinedTombs = mergeTimestampMaps(localTombs, remoteTombs);
  if (local === undefined && remote === undefined) {
    return {
      record: undefined,
      timestamps: undefined,
      tombstones: pruneTimestampMap(combinedTombs),
    };
  }

  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  for (const k of Object.keys(local ?? {})) {
    if (!seen.has(k)) {
      seen.add(k);
      orderedKeys.push(k);
    }
  }
  for (const k of Object.keys(remote ?? {})) {
    if (!seen.has(k)) {
      seen.add(k);
      orderedKeys.push(k);
    }
  }

  const outRec: Record<string, V> = {};
  const outTs: Record<string, number> = {};
  const outTombs: Record<string, number> = { ...combinedTombs };

  for (const key of orderedKeys) {
    const hasL = local !== undefined && Object.prototype.hasOwnProperty.call(local, key);
    const hasR = remote !== undefined && Object.prototype.hasOwnProperty.call(remote, key);
    const lTime = isValidTs(localTs?.[key]) ? localTs![key]! : 0;
    const rTime = isValidTs(remoteTs?.[key]) ? remoteTs![key]! : 0;

    let winner: V;
    let winTs: number;
    if (hasL && hasR) {
      if (rTime >= lTime) {
        winner = remote![key]!;
        winTs = rTime;
      } else {
        winner = local![key]!;
        winTs = lTime;
      }
    } else if (hasR) {
      winner = remote![key]!;
      winTs = rTime;
    } else {
      winner = local![key]!;
      winTs = lTime;
    }

    const ownDelTs = outTombs[key];
    const parentDelTs = options?.parentTombs?.[key];
    const effectiveDelTs =
      ownDelTs !== undefined && parentDelTs !== undefined
        ? Math.max(ownDelTs, parentDelTs)
        : (ownDelTs ?? parentDelTs);

    if (effectiveDelTs !== undefined && effectiveDelTs >= winTs) {
      if (parentDelTs !== undefined && (ownDelTs === undefined || parentDelTs > ownDelTs)) {
        outTombs[key] = parentDelTs;
      }
      continue;
    }
    if (ownDelTs !== undefined && winTs > ownDelTs) {
      delete outTombs[key];
    }
    outRec[key] = winner;
    if (winTs > 0) outTs[key] = winTs;
  }

  const hasEntries = Object.keys(outRec).length > 0;
  return {
    record: hasEntries || !options?.omitWhenEmpty ? outRec : undefined,
    timestamps: Object.keys(outTs).length > 0 ? outTs : undefined,
    tombstones: pruneTimestampMap(outTombs),
  };
}

function cloneProviderPoolSecrets(
  source: Readonly<Record<string, Readonly<Record<string, string>>>>,
): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const [providerId, slots] of Object.entries(source)) {
    out[providerId] = { ...slots };
  }
  return out;
}

function mergeProviderPoolSecretsWithTombstones(
  local: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
  remote: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
  localTs: Readonly<Record<string, Readonly<Record<string, number>>>> | undefined,
  remoteTs: Readonly<Record<string, Readonly<Record<string, number>>>> | undefined,
  localTombs: Readonly<Record<string, Readonly<Record<string, number>>>> | undefined,
  remoteTombs: Readonly<Record<string, Readonly<Record<string, number>>>> | undefined,
  providerTombs: Readonly<Record<string, number>> | undefined,
): {
  readonly record: Record<string, Record<string, string>> | undefined;
  readonly timestamps: Record<string, Record<string, number>> | undefined;
  readonly tombstones: Record<string, Record<string, number>> | undefined;
} {
  const allProviderIds = new Set<string>([
    ...Object.keys(local ?? {}),
    ...Object.keys(remote ?? {}),
    ...Object.keys(localTombs ?? {}),
    ...Object.keys(remoteTombs ?? {}),
  ]);
  if (local === undefined && remote === undefined) {
    const mergedTombs: Record<string, Record<string, number>> = {};
    for (const pid of allProviderIds) {
      const t = mergeTimestampMaps(localTombs?.[pid], remoteTombs?.[pid]);
      if (Object.keys(t).length > 0) mergedTombs[pid] = t;
    }
    return {
      record: undefined,
      timestamps: undefined,
      tombstones: pruneNestedTimestampMap(mergedTombs),
    };
  }

  const outRec: Record<string, Record<string, string>> = {};
  const outTs: Record<string, Record<string, number>> = {};
  const outTombs: Record<string, Record<string, number>> = {};

  for (const pid of allProviderIds) {
    const parentDelTs = providerTombs?.[pid];
    const slotIds = new Set<string>([
      ...Object.keys(local?.[pid] ?? {}),
      ...Object.keys(remote?.[pid] ?? {}),
      ...Object.keys(localTombs?.[pid] ?? {}),
      ...Object.keys(remoteTombs?.[pid] ?? {}),
    ]);
    const combinedTombs = mergeTimestampMaps(localTombs?.[pid], remoteTombs?.[pid]);
    const pidTombs: Record<string, number> = { ...combinedTombs };
    const pidRec: Record<string, string> = {};
    const pidTs: Record<string, number> = {};

    for (const slotId of slotIds) {
      const lVal = local?.[pid]?.[slotId];
      const rVal = remote?.[pid]?.[slotId];
      if (lVal === undefined && rVal === undefined) continue;
      const lTime = isValidTs(localTs?.[pid]?.[slotId]) ? localTs![pid]![slotId]! : 0;
      const rTime = isValidTs(remoteTs?.[pid]?.[slotId]) ? remoteTs![pid]![slotId]! : 0;

      let winner: string;
      let winTs: number;
      if (lVal !== undefined && rVal !== undefined) {
        if (rTime >= lTime) {
          winner = rVal;
          winTs = rTime;
        } else {
          winner = lVal;
          winTs = lTime;
        }
      } else if (rVal !== undefined) {
        winner = rVal;
        winTs = rTime;
      } else {
        winner = lVal!;
        winTs = lTime;
      }

      const ownDelTs = pidTombs[slotId];
      const effectiveDelTs =
        ownDelTs !== undefined && parentDelTs !== undefined
          ? Math.max(ownDelTs, parentDelTs)
          : (ownDelTs ?? parentDelTs);

      if (effectiveDelTs !== undefined && effectiveDelTs >= winTs) {
        if (parentDelTs !== undefined && (ownDelTs === undefined || parentDelTs > ownDelTs)) {
          pidTombs[slotId] = parentDelTs;
        }
        continue;
      }
      if (ownDelTs !== undefined && winTs > ownDelTs) {
        delete pidTombs[slotId];
      }
      pidRec[slotId] = winner;
      if (winTs > 0) pidTs[slotId] = winTs;
    }

    if (Object.keys(pidRec).length > 0) outRec[pid] = pidRec;
    if (Object.keys(pidTs).length > 0) outTs[pid] = pidTs;
    if (Object.keys(pidTombs).length > 0) outTombs[pid] = pidTombs;
  }

  return {
    record: Object.keys(outRec).length > 0 ? outRec : undefined,
    timestamps: Object.keys(outTs).length > 0 ? outTs : undefined,
    tombstones: pruneNestedTimestampMap(outTombs),
  };
}

function cloneAccountSecrets(
  source: Readonly<Record<string, HaloSyncAccountSecret>>,
): Record<string, HaloSyncAccountSecret> {
  const out: Record<string, HaloSyncAccountSecret> = {};
  for (const [id, entry] of Object.entries(source)) {
    out[id] = { ...entry };
  }
  return out;
}

function mergeAccountSecretsWithTombstones(
  local: Readonly<Record<string, HaloSyncAccountSecret>> | undefined,
  remote: Readonly<Record<string, HaloSyncAccountSecret>> | undefined,
  localTs: Readonly<Record<string, Readonly<Partial<Record<HaloSyncAccountSecretField, number>>>>> | undefined,
  remoteTs: Readonly<Record<string, Readonly<Partial<Record<HaloSyncAccountSecretField, number>>>>> | undefined,
  localTombs: Readonly<Record<string, Readonly<Partial<Record<HaloSyncAccountSecretField, number>>>>> | undefined,
  remoteTombs: Readonly<Record<string, Readonly<Partial<Record<HaloSyncAccountSecretField, number>>>>> | undefined,
  accountTombs: Readonly<Record<string, number>> | undefined,
): {
  readonly record: Record<string, HaloSyncAccountSecret> | undefined;
  readonly timestamps: Record<string, Partial<Record<HaloSyncAccountSecretField, number>>> | undefined;
  readonly tombstones: Record<string, Partial<Record<HaloSyncAccountSecretField, number>>> | undefined;
} {
  const allAccountIds = new Set<string>([
    ...Object.keys(local ?? {}),
    ...Object.keys(remote ?? {}),
    ...Object.keys(localTombs ?? {}),
    ...Object.keys(remoteTombs ?? {}),
  ]);
  if (local === undefined && remote === undefined) {
    const mergedTombs: Record<string, Partial<Record<HaloSyncAccountSecretField, number>>> = {};
    for (const id of allAccountIds) {
      const bucket: Partial<Record<HaloSyncAccountSecretField, number>> = {};
      for (const field of ACCOUNT_SECRET_FIELDS) {
        const lt = localTombs?.[id]?.[field];
        const rt = remoteTombs?.[id]?.[field];
        const ts = lt !== undefined && rt !== undefined ? Math.max(lt, rt) : (lt ?? rt);
        if (isValidTs(ts)) bucket[field] = ts;
      }
      if (Object.keys(bucket).length > 0) mergedTombs[id] = bucket;
    }
    return {
      record: undefined,
      timestamps: undefined,
      tombstones: pruneAccountSecretTimestampMap(mergedTombs),
    };
  }

  const outRec: Record<string, HaloSyncAccountSecret> = {};
  const outTs: Record<string, Partial<Record<HaloSyncAccountSecretField, number>>> = {};
  const outTombs: Record<string, Partial<Record<HaloSyncAccountSecretField, number>>> = {};

  for (const id of allAccountIds) {
    const parentDelTs = accountTombs?.[id];
    const accRec: { apiKey?: string; usageCookie?: string; slotRaw?: string } = {};
    const accTs: Partial<Record<HaloSyncAccountSecretField, number>> = {};
    const accTombs: Partial<Record<HaloSyncAccountSecretField, number>> = {};

    for (const field of ACCOUNT_SECRET_FIELDS) {
      const lt = localTombs?.[id]?.[field];
      const rt = remoteTombs?.[id]?.[field];
      const combinedOwnDel = lt !== undefined && rt !== undefined ? Math.max(lt, rt) : (lt ?? rt);
      if (isValidTs(combinedOwnDel)) accTombs[field] = combinedOwnDel;

      const lVal = local?.[id]?.[field];
      const rVal = remote?.[id]?.[field];
      if (lVal === undefined && rVal === undefined) continue;
      const lTime = isValidTs(localTs?.[id]?.[field]) ? localTs![id]![field]! : 0;
      const rTime = isValidTs(remoteTs?.[id]?.[field]) ? remoteTs![id]![field]! : 0;

      let winner: string;
      let winTs: number;
      if (lVal !== undefined && rVal !== undefined) {
        if (rTime >= lTime) {
          winner = rVal;
          winTs = rTime;
        } else {
          winner = lVal;
          winTs = lTime;
        }
      } else if (rVal !== undefined) {
        winner = rVal;
        winTs = rTime;
      } else {
        winner = lVal!;
        winTs = lTime;
      }

      const ownDelTs = accTombs[field];
      const effectiveDelTs =
        ownDelTs !== undefined && parentDelTs !== undefined
          ? Math.max(ownDelTs, parentDelTs)
          : (ownDelTs ?? parentDelTs);

      if (effectiveDelTs !== undefined && effectiveDelTs >= winTs) {
        if (parentDelTs !== undefined && (ownDelTs === undefined || parentDelTs > ownDelTs)) {
          accTombs[field] = parentDelTs;
        }
        continue;
      }
      if (ownDelTs !== undefined && winTs > ownDelTs) {
        delete accTombs[field];
      }
      accRec[field] = winner;
      if (winTs > 0) accTs[field] = winTs;
    }

    if (Object.keys(accRec).length > 0) outRec[id] = accRec;
    if (Object.keys(accTs).length > 0) outTs[id] = accTs;
    if (Object.keys(accTombs).length > 0) outTombs[id] = accTombs;
  }

  return {
    record: Object.keys(outRec).length > 0 ? outRec : undefined,
    timestamps: Object.keys(outTs).length > 0 ? outTs : undefined,
    tombstones: pruneAccountSecretTimestampMap(outTombs),
  };
}

function mergeStringSetWithTombstones(
  local: readonly string[],
  remote: readonly string[],
  localTs: Readonly<Record<string, number>> | undefined,
  remoteTs: Readonly<Record<string, number>> | undefined,
  localTombs: Readonly<Record<string, number>> | undefined,
  remoteTombs: Readonly<Record<string, number>> | undefined,
): {
  readonly items: string[];
  readonly timestamps: Record<string, number> | undefined;
  readonly tombstones: Record<string, number> | undefined;
} {
  const combinedTombs = mergeTimestampMaps(localTombs, remoteTombs);
  const outTombs: Record<string, number> = { ...combinedTombs };
  const outTs: Record<string, number> = {};
  const outItems: string[] = [];
  const seen = new Set<string>();
  const localSet = new Set(local);
  const remoteSet = new Set(remote);

  for (const term of [...local, ...remote]) {
    if (seen.has(term)) continue;
    seen.add(term);
    const lTime = localSet.has(term) && isValidTs(localTs?.[term]) ? localTs![term]! : 0;
    const rTime = remoteSet.has(term) && isValidTs(remoteTs?.[term]) ? remoteTs![term]! : 0;
    const winTs = Math.max(lTime, rTime);
    const delTs = outTombs[term];
    if (delTs !== undefined && delTs >= winTs) {
      continue;
    }
    if (delTs !== undefined && winTs > delTs) {
      delete outTombs[term];
    }
    outItems.push(term);
    if (winTs > 0) outTs[term] = winTs;
  }

  return {
    items: outItems,
    timestamps: Object.keys(outTs).length > 0 ? outTs : undefined,
    tombstones: pruneTimestampMap(outTombs),
  };
}

function mergePrivacyMaskingWithTombstones(
  local: PrivacyMaskingConfig | undefined,
  remote: PrivacyMaskingConfig | undefined,
  localScalarTs: number | undefined,
  remoteScalarTs: number | undefined,
  localTermsTs: Readonly<Record<string, number>> | undefined,
  remoteTermsTs: Readonly<Record<string, number>> | undefined,
  localTermsTombs: Readonly<Record<string, number>> | undefined,
  remoteTermsTombs: Readonly<Record<string, number>> | undefined,
  localNeverTs: Readonly<Record<string, number>> | undefined,
  remoteNeverTs: Readonly<Record<string, number>> | undefined,
  localNeverTombs: Readonly<Record<string, number>> | undefined,
  remoteNeverTombs: Readonly<Record<string, number>> | undefined,
): {
  readonly value: PrivacyMaskingConfig | undefined;
  readonly scalarTs: number | undefined;
  readonly customTermsTs: Record<string, number> | undefined;
  readonly customTermsTombs: Record<string, number> | undefined;
  readonly neverMaskTs: Record<string, number> | undefined;
  readonly neverMaskTombs: Record<string, number> | undefined;
} {
  if (local === undefined) {
    return {
      value: remote,
      scalarTs: isValidTs(remoteScalarTs) && remoteScalarTs > 0 ? remoteScalarTs : undefined,
      customTermsTs: pruneTimestampMap(remoteTermsTs, Number.MAX_SAFE_INTEGER),
      customTermsTombs: pruneTimestampMap(mergeTimestampMaps(localTermsTombs, remoteTermsTombs)),
      neverMaskTs: pruneTimestampMap(remoteNeverTs, Number.MAX_SAFE_INTEGER),
      neverMaskTombs: pruneTimestampMap(mergeTimestampMaps(localNeverTombs, remoteNeverTombs)),
    };
  }
  if (remote === undefined) {
    return {
      value: local,
      scalarTs: isValidTs(localScalarTs) && localScalarTs > 0 ? localScalarTs : undefined,
      customTermsTs: pruneTimestampMap(localTermsTs, Number.MAX_SAFE_INTEGER),
      customTermsTombs: pruneTimestampMap(mergeTimestampMaps(localTermsTombs, remoteTermsTombs)),
      neverMaskTs: pruneTimestampMap(localNeverTs, Number.MAX_SAFE_INTEGER),
      neverMaskTombs: pruneTimestampMap(mergeTimestampMaps(localNeverTombs, remoteNeverTombs)),
    };
  }

  const lTs = isValidTs(localScalarTs) ? localScalarTs : 0;
  const rTs = isValidTs(remoteScalarTs) ? remoteScalarTs : 0;
  const base = rTs >= lTs ? { ...local, ...remote } : { ...remote, ...local };
  const winScalarTs = Math.max(lTs, rTs);

  const customTerms = mergeStringSetWithTombstones(
    local.customTerms,
    remote.customTerms,
    localTermsTs,
    remoteTermsTs,
    localTermsTombs,
    remoteTermsTombs,
  );
  const neverMask = mergeStringSetWithTombstones(
    local.neverMask,
    remote.neverMask,
    localNeverTs,
    remoteNeverTs,
    localNeverTombs,
    remoteNeverTombs,
  );

  return {
    value: {
      ...base,
      customTerms: customTerms.items,
      neverMask: neverMask.items,
    },
    scalarTs: winScalarTs > 0 ? winScalarTs : undefined,
    customTermsTs: customTerms.timestamps,
    customTermsTombs: customTerms.tombstones,
    neverMaskTs: neverMask.timestamps,
    neverMaskTombs: neverMask.tombstones,
  };
}

function mergeScalarField<T>(
  local: T | undefined,
  remote: T | undefined,
  localTs: number | undefined,
  remoteTs: number | undefined,
  legacyCombine?: (l: T, r: T) => T,
): { readonly value: T | undefined; readonly ts: number | undefined } {
  const lTs = isValidTs(localTs) ? localTs : 0;
  const rTs = isValidTs(remoteTs) ? remoteTs : 0;
  if (local === undefined && remote === undefined) {
    return { value: undefined, ts: undefined };
  }
  if (local === undefined) {
    return { value: remote, ts: rTs > 0 ? rTs : undefined };
  }
  if (remote === undefined) {
    return { value: local, ts: lTs > 0 ? lTs : undefined };
  }
  if (lTs > 0 || rTs > 0) {
    return rTs >= lTs ? { value: remote, ts: rTs } : { value: local, ts: lTs };
  }
  return {
    value: legacyCombine ? legacyCombine(local, remote) : remote,
    ts: undefined,
  };
}

/**
 * 合并本地与远端配置同步负载：
 * - `'overwrite'`：远端存在的配置分区直接覆盖本地，远端未提供的分区保留本地。
 * - `'merge'`：基于 LWW-Element-Set（条目时间戳 + tombstone 逻辑删除）按 `id` / `backendId` 合并，
 *   首次接入不误删本地独有条目，已同步后的删除操作可跨端准确传播且不复活。
 */
export function mergeSyncPayloads(
  local: HaloSyncPayload,
  remote: HaloSyncPayload,
  strategy: 'merge' | 'overwrite',
): HaloSyncPayload {
  const exportedAt = Math.max(local.exportedAt, remote.exportedAt);

  if (strategy === 'overwrite') {
    const providers = remote.providers !== undefined ? [...remote.providers] : local.providers ? [...local.providers] : undefined;
    const providerSecrets =
      remote.providerSecrets !== undefined
        ? { ...remote.providerSecrets }
        : local.providerSecrets
          ? { ...local.providerSecrets }
          : undefined;
    const providerPoolSecrets =
      remote.providerPoolSecrets !== undefined
        ? cloneProviderPoolSecrets(remote.providerPoolSecrets)
        : local.providerPoolSecrets
          ? cloneProviderPoolSecrets(local.providerPoolSecrets)
          : undefined;
    const accounts = remote.accounts !== undefined ? [...remote.accounts] : local.accounts ? [...local.accounts] : undefined;
    const accountSecrets =
      remote.accountSecrets !== undefined
        ? cloneAccountSecrets(remote.accountSecrets)
        : local.accountSecrets
          ? cloneAccountSecrets(local.accountSecrets)
          : undefined;
    const backendChannels =
      remote.backendChannels !== undefined
        ? { ...remote.backendChannels }
        : local.backendChannels
          ? { ...local.backendChannels }
          : undefined;
    const accountAutomation = remote.accountAutomation !== undefined ? remote.accountAutomation : local.accountAutomation;
    const privacyMasking = remote.privacyMasking !== undefined ? remote.privacyMasking : local.privacyMasking;
    const privacyHmacKey = remote.privacyHmacKey !== undefined ? remote.privacyHmacKey : local.privacyHmacKey;
    const usageBudget = remote.usageBudget !== undefined ? remote.usageBudget : local.usageBudget;
    const mcpServers = remote.mcpServers !== undefined ? [...remote.mcpServers] : local.mcpServers ? [...local.mcpServers] : undefined;
    const streamContinuationEnabled =
      remote.streamContinuationEnabled !== undefined
        ? remote.streamContinuationEnabled
        : local.streamContinuationEnabled;
    const protocolGatewayEnabled =
      remote.protocolGatewayEnabled !== undefined ? remote.protocolGatewayEnabled : local.protocolGatewayEnabled;
    const includesSecrets = Boolean(
      remote.includesSecrets ||
        (local.includesSecrets && (providerSecrets || providerPoolSecrets || accountSecrets || privacyHmacKey)),
    );
    const tombstones = compactTombstones(remote.tombstones ?? local.tombstones);
    const itemTimestamps = compactItemTimestamps(remote.itemTimestamps ?? local.itemTimestamps);

    return {
      version: CONFIG_SYNC_BUNDLE_VERSION,
      exportedAt,
      includesSecrets,
      ...(providers !== undefined ? { providers } : {}),
      ...(providerSecrets !== undefined ? { providerSecrets } : {}),
      ...(providerPoolSecrets !== undefined ? { providerPoolSecrets } : {}),
      ...(accounts !== undefined ? { accounts } : {}),
      ...(accountSecrets !== undefined ? { accountSecrets } : {}),
      ...(backendChannels !== undefined ? { backendChannels } : {}),
      ...(accountAutomation !== undefined ? { accountAutomation } : {}),
      ...(privacyMasking !== undefined ? { privacyMasking } : {}),
      ...(privacyHmacKey !== undefined ? { privacyHmacKey } : {}),
      ...(usageBudget !== undefined ? { usageBudget } : {}),
      ...(mcpServers !== undefined ? { mcpServers } : {}),
      ...(streamContinuationEnabled !== undefined ? { streamContinuationEnabled } : {}),
      ...(protocolGatewayEnabled !== undefined ? { protocolGatewayEnabled } : {}),
      ...(tombstones ? { tombstones } : {}),
      ...(itemTimestamps ? { itemTimestamps } : {}),
    };
  }

  const includesSecrets = Boolean(local.includesSecrets || remote.includesSecrets);
  const providersMerged = mergeByIdWithTombstones(
    local.providers,
    remote.providers,
    local.itemTimestamps?.providers,
    remote.itemTimestamps?.providers,
    local.tombstones?.providers,
    remote.tombstones?.providers,
  );
  const providerSecretsMerged = mergeRecordWithTombstones(
    local.providerSecrets,
    remote.providerSecrets,
    local.itemTimestamps?.providerSecrets,
    remote.itemTimestamps?.providerSecrets,
    local.tombstones?.providerSecrets,
    remote.tombstones?.providerSecrets,
    {
      ...(providersMerged.tombstones ? { parentTombs: providersMerged.tombstones } : {}),
      omitWhenEmpty: true,
    },
  );
  const providerPoolSecretsMerged = mergeProviderPoolSecretsWithTombstones(
    local.providerPoolSecrets,
    remote.providerPoolSecrets,
    local.itemTimestamps?.providerPoolSecrets,
    remote.itemTimestamps?.providerPoolSecrets,
    local.tombstones?.providerPoolSecrets,
    remote.tombstones?.providerPoolSecrets,
    providersMerged.tombstones,
  );
  const accountsMerged = mergeByIdWithTombstones(
    local.accounts,
    remote.accounts,
    local.itemTimestamps?.accounts,
    remote.itemTimestamps?.accounts,
    local.tombstones?.accounts,
    remote.tombstones?.accounts,
  );
  const accountSecretsMerged = mergeAccountSecretsWithTombstones(
    local.accountSecrets,
    remote.accountSecrets,
    local.itemTimestamps?.accountSecrets,
    remote.itemTimestamps?.accountSecrets,
    local.tombstones?.accountSecrets,
    remote.tombstones?.accountSecrets,
    accountsMerged.tombstones,
  );
  const backendChannelsMerged = mergeRecordWithTombstones(
    local.backendChannels,
    remote.backendChannels,
    local.itemTimestamps?.backendChannels,
    remote.itemTimestamps?.backendChannels,
    local.tombstones?.backendChannels,
    remote.tombstones?.backendChannels,
  );
  const mcpServersMerged = mergeByIdWithTombstones(
    local.mcpServers,
    remote.mcpServers,
    local.itemTimestamps?.mcpServers,
    remote.itemTimestamps?.mcpServers,
    local.tombstones?.mcpServers,
    remote.tombstones?.mcpServers,
  );

  const accountAutomationMerged = mergeScalarField(
    local.accountAutomation,
    remote.accountAutomation,
    local.itemTimestamps?.scalars?.accountAutomation,
    remote.itemTimestamps?.scalars?.accountAutomation,
    (l, r) => ({ ...l, ...r }),
  );
  const privacyMaskingMerged = mergePrivacyMaskingWithTombstones(
    local.privacyMasking,
    remote.privacyMasking,
    local.itemTimestamps?.scalars?.privacyMasking,
    remote.itemTimestamps?.scalars?.privacyMasking,
    local.itemTimestamps?.privacyCustomTerms,
    remote.itemTimestamps?.privacyCustomTerms,
    local.tombstones?.privacyCustomTerms,
    remote.tombstones?.privacyCustomTerms,
    local.itemTimestamps?.privacyNeverMask,
    remote.itemTimestamps?.privacyNeverMask,
    local.tombstones?.privacyNeverMask,
    remote.tombstones?.privacyNeverMask,
  );
  const privacyHmacKeyMerged = mergeScalarField(
    local.privacyHmacKey,
    remote.privacyHmacKey,
    local.itemTimestamps?.scalars?.privacyHmacKey,
    remote.itemTimestamps?.scalars?.privacyHmacKey,
  );
  const usageBudgetMerged = mergeScalarField(
    local.usageBudget,
    remote.usageBudget,
    local.itemTimestamps?.scalars?.usageBudget,
    remote.itemTimestamps?.scalars?.usageBudget,
    (l, r) => ({ ...l, ...r }),
  );
  const streamContinuationMerged = mergeScalarField(
    local.streamContinuationEnabled,
    remote.streamContinuationEnabled,
    local.itemTimestamps?.scalars?.streamContinuationEnabled,
    remote.itemTimestamps?.scalars?.streamContinuationEnabled,
  );
  const protocolGatewayMerged = mergeScalarField(
    local.protocolGatewayEnabled,
    remote.protocolGatewayEnabled,
    local.itemTimestamps?.scalars?.protocolGatewayEnabled,
    remote.itemTimestamps?.scalars?.protocolGatewayEnabled,
  );

  const mergedScalars: Partial<Record<HaloSyncScalarField, number>> = {
    ...(accountAutomationMerged.ts !== undefined ? { accountAutomation: accountAutomationMerged.ts } : {}),
    ...(privacyMaskingMerged.scalarTs !== undefined ? { privacyMasking: privacyMaskingMerged.scalarTs } : {}),
    ...(includesSecrets && privacyHmacKeyMerged.ts !== undefined ? { privacyHmacKey: privacyHmacKeyMerged.ts } : {}),
    ...(usageBudgetMerged.ts !== undefined ? { usageBudget: usageBudgetMerged.ts } : {}),
    ...(streamContinuationMerged.ts !== undefined ? { streamContinuationEnabled: streamContinuationMerged.ts } : {}),
    ...(protocolGatewayMerged.ts !== undefined ? { protocolGatewayEnabled: protocolGatewayMerged.ts } : {}),
  };

  const mergedTombstones = compactTombstones({
    ...(providersMerged.tombstones ? { providers: providersMerged.tombstones } : {}),
    ...(includesSecrets && providerSecretsMerged.tombstones ? { providerSecrets: providerSecretsMerged.tombstones } : {}),
    ...(includesSecrets && providerPoolSecretsMerged.tombstones
      ? { providerPoolSecrets: providerPoolSecretsMerged.tombstones }
      : {}),
    ...(accountsMerged.tombstones ? { accounts: accountsMerged.tombstones } : {}),
    ...(includesSecrets && accountSecretsMerged.tombstones ? { accountSecrets: accountSecretsMerged.tombstones } : {}),
    ...(backendChannelsMerged.tombstones ? { backendChannels: backendChannelsMerged.tombstones } : {}),
    ...(mcpServersMerged.tombstones ? { mcpServers: mcpServersMerged.tombstones } : {}),
    ...(privacyMaskingMerged.customTermsTombs ? { privacyCustomTerms: privacyMaskingMerged.customTermsTombs } : {}),
    ...(privacyMaskingMerged.neverMaskTombs ? { privacyNeverMask: privacyMaskingMerged.neverMaskTombs } : {}),
  });

  const mergedItemTimestamps = compactItemTimestamps({
    ...(providersMerged.timestamps ? { providers: providersMerged.timestamps } : {}),
    ...(includesSecrets && providerSecretsMerged.timestamps ? { providerSecrets: providerSecretsMerged.timestamps } : {}),
    ...(includesSecrets && providerPoolSecretsMerged.timestamps
      ? { providerPoolSecrets: providerPoolSecretsMerged.timestamps }
      : {}),
    ...(accountsMerged.timestamps ? { accounts: accountsMerged.timestamps } : {}),
    ...(includesSecrets && accountSecretsMerged.timestamps ? { accountSecrets: accountSecretsMerged.timestamps } : {}),
    ...(backendChannelsMerged.timestamps ? { backendChannels: backendChannelsMerged.timestamps } : {}),
    ...(mcpServersMerged.timestamps ? { mcpServers: mcpServersMerged.timestamps } : {}),
    ...(privacyMaskingMerged.customTermsTs ? { privacyCustomTerms: privacyMaskingMerged.customTermsTs } : {}),
    ...(privacyMaskingMerged.neverMaskTs ? { privacyNeverMask: privacyMaskingMerged.neverMaskTs } : {}),
    ...(Object.keys(mergedScalars).length > 0 ? { scalars: mergedScalars } : {}),
  });

  return {
    version: CONFIG_SYNC_BUNDLE_VERSION,
    exportedAt,
    includesSecrets,
    ...(providersMerged.items !== undefined ? { providers: providersMerged.items } : {}),
    ...(includesSecrets && providerSecretsMerged.record !== undefined
      ? { providerSecrets: providerSecretsMerged.record }
      : {}),
    ...(includesSecrets && providerPoolSecretsMerged.record !== undefined
      ? { providerPoolSecrets: providerPoolSecretsMerged.record }
      : {}),
    ...(accountsMerged.items !== undefined ? { accounts: accountsMerged.items } : {}),
    ...(includesSecrets && accountSecretsMerged.record !== undefined
      ? { accountSecrets: accountSecretsMerged.record }
      : {}),
    ...(backendChannelsMerged.record !== undefined ? { backendChannels: backendChannelsMerged.record } : {}),
    ...(accountAutomationMerged.value !== undefined ? { accountAutomation: accountAutomationMerged.value } : {}),
    ...(privacyMaskingMerged.value !== undefined ? { privacyMasking: privacyMaskingMerged.value } : {}),
    ...(includesSecrets && privacyHmacKeyMerged.value !== undefined ? { privacyHmacKey: privacyHmacKeyMerged.value } : {}),
    ...(usageBudgetMerged.value !== undefined ? { usageBudget: usageBudgetMerged.value } : {}),
    ...(mcpServersMerged.items !== undefined ? { mcpServers: mcpServersMerged.items } : {}),
    ...(streamContinuationMerged.value !== undefined
      ? { streamContinuationEnabled: streamContinuationMerged.value }
      : {}),
    ...(protocolGatewayMerged.value !== undefined ? { protocolGatewayEnabled: protocolGatewayMerged.value } : {}),
    ...(mergedTombstones ? { tombstones: mergedTombstones } : {}),
    ...(mergedItemTimestamps ? { itemTimestamps: mergedItemTimestamps } : {}),
  };
}

function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : stableJsonStringify(item))).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonStringify(rec[k])}`).join(',')}}`;
}

function hashSyncValue(value: unknown): string {
  return createHash('sha256').update(`halo-sync-v1:${stableJsonStringify(value)}`, 'utf8').digest('hex');
}

/** 计算同步负载的语义内容摘要（含删除记录与条目时间戳，忽略 `exportedAt`），用于决定是否需要重推远端。 */
export function syncPayloadSemanticDigest(payload: HaloSyncPayload): string {
  const { exportedAt: _omit, ...semantic } = normalizePayloadForStorage(payload);
  return createHash('sha256').update(stableJsonStringify(semantic), 'utf8').digest('hex');
}

/** 计算同步负载的纯业务内容摘要（忽略 `exportedAt`/`tombstones`/`itemTimestamps`），用于判断是否需要回写本地设置。 */
export function syncPayloadContentDigest(payload: HaloSyncPayload): string {
  const {
    exportedAt: _omit,
    tombstones: _t,
    itemTimestamps: _ts,
    ...content
  } = normalizePayloadForStorage(payload);
  return createHash('sha256').update(stableJsonStringify(content), 'utf8').digest('hex');
}

function privacyMaskingScalarPart(config: PrivacyMaskingConfig): Record<string, unknown> {
  const { customTerms: _ct, neverMask: _nm, ...scalars } = config;
  return scalars;
}

function parseBaselineEntryMap(raw: unknown): Record<string, SyncBaselineEntry> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, SyncBaselineEntry> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue;
    const rec = v as Partial<SyncBaselineEntry>;
    if (typeof rec.hash === 'string' && rec.hash && isValidTs(rec.updatedAt)) {
      out[k] = { hash: rec.hash, updatedAt: rec.updatedAt };
    }
  }
  return out;
}

function parseNestedBaselineEntryMap(raw: unknown): Record<string, Record<string, SyncBaselineEntry>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, Record<string, SyncBaselineEntry>> = {};
  for (const [outer, inner] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = parseBaselineEntryMap(inner);
    if (Object.keys(parsed).length > 0) out[outer] = parsed;
  }
  return out;
}

function parseAccountSecretBaselineMap(
  raw: unknown,
): Record<string, Partial<Record<HaloSyncAccountSecretField, SyncBaselineEntry>>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, Partial<Record<HaloSyncAccountSecretField, SyncBaselineEntry>>> = {};
  for (const [id, inner] of Object.entries(raw as Record<string, unknown>)) {
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) continue;
    const rec = inner as Record<string, unknown>;
    const bucket: Partial<Record<HaloSyncAccountSecretField, SyncBaselineEntry>> = {};
    for (const field of ACCOUNT_SECRET_FIELDS) {
      const entry = rec[field] as Partial<SyncBaselineEntry> | undefined;
      if (entry && typeof entry.hash === 'string' && entry.hash && isValidTs(entry.updatedAt)) {
        bucket[field] = { hash: entry.hash, updatedAt: entry.updatedAt };
      }
    }
    if (Object.keys(bucket).length > 0) out[id] = bucket;
  }
  return out;
}

/** 解析单端本地持久化的同步基线状态。 */
export function parseLocalConfigSyncState(raw: unknown): LocalConfigSyncState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (rec.version !== 1 || typeof rec.targetKey !== 'string' || !rec.targetKey) return undefined;
  const scalarsRaw = parseBaselineEntryMap(rec.scalars);
  const scalars: Partial<Record<HaloSyncScalarField, SyncBaselineEntry>> = {};
  for (const [k, v] of Object.entries(scalarsRaw)) {
    scalars[k as HaloSyncScalarField] = v;
  }
  return {
    version: 1,
    targetKey: rec.targetKey,
    ...(typeof rec.lastSyncedEnvelopeSha256 === 'string' && rec.lastSyncedEnvelopeSha256
      ? { lastSyncedEnvelopeSha256: rec.lastSyncedEnvelopeSha256 }
      : {}),
    initialized: rec.initialized === true,
    providers: parseBaselineEntryMap(rec.providers),
    providerSecrets: parseBaselineEntryMap(rec.providerSecrets),
    providerPoolSecrets: parseNestedBaselineEntryMap(rec.providerPoolSecrets),
    accounts: parseBaselineEntryMap(rec.accounts),
    accountSecrets: parseAccountSecretBaselineMap(rec.accountSecrets),
    backendChannels: parseBaselineEntryMap(rec.backendChannels),
    mcpServers: parseBaselineEntryMap(rec.mcpServers),
    privacyCustomTerms: pruneTimestampMap(rec.privacyCustomTerms as Record<string, number> | undefined, Number.MAX_SAFE_INTEGER) ?? {},
    privacyNeverMask: pruneTimestampMap(rec.privacyNeverMask as Record<string, number> | undefined, Number.MAX_SAFE_INTEGER) ?? {},
    scalars,
    tombstones: compactTombstones(rec.tombstones as HaloSyncTombstones | undefined) ?? {},
  };
}

/**
 * 结合上次同步基线为当前本地同步负载补充 `itemTimestamps` 与 `tombstones`：
 * - 未初始化或切换了 `targetKey` 时不伪造删除记录，保障首次接入两端无损并集合并；
 * - 已初始化时，对比当前本地与基线哈希，准确识别本地编辑、新增与删除，使删掉的项能跨端传播而不复活。
 */
export function annotateLocalSyncPayload(
  rawLocal: HaloSyncPayload,
  prevState: LocalConfigSyncState | undefined,
  targetKey: string,
  nowMs: number = Date.now(),
): HaloSyncPayload {
  const normalized = normalizePayloadForStorage(rawLocal);
  if (!prevState || prevState.targetKey !== targetKey || !prevState.initialized) {
    return normalized;
  }

  const diffMap = <V>(
    current: ReadonlyMap<string, V>,
    baseline: Readonly<Record<string, SyncBaselineEntry>>,
    prevTombs: Readonly<Record<string, number>> | undefined,
  ): { readonly timestamps: Record<string, number>; readonly tombstones: Record<string, number> } => {
    const timestamps: Record<string, number> = {};
    const tombstones: Record<string, number> = { ...(prevTombs ?? {}) };

    for (const [id, item] of current) {
      const hash = hashSyncValue(item);
      const base = baseline[id];
      const prevDel = tombstones[id];
      if (!base || base.hash !== hash) {
        const ts = Math.max(nowMs, (base?.updatedAt ?? 0) + 1, (prevDel ?? 0) + 1);
        timestamps[id] = ts;
        if (prevDel !== undefined) delete tombstones[id];
      } else {
        timestamps[id] = base.updatedAt;
      }
    }
    for (const [id, base] of Object.entries(baseline)) {
      if (!current.has(id)) {
        const prevDel = tombstones[id];
        tombstones[id] = Math.max(nowMs, base.updatedAt + 1, prevDel ?? 0);
      }
    }
    return { timestamps, tombstones };
  };

  const providersMap = new Map((normalized.providers ?? []).map((p) => [p.id, p]));
  const providersDiff = diffMap(providersMap, prevState.providers, prevState.tombstones.providers);

  const accountsMap = new Map((normalized.accounts ?? []).map((a) => [a.id, a]));
  const accountsDiff = diffMap(accountsMap, prevState.accounts, prevState.tombstones.accounts);

  const mcpMap = new Map((normalized.mcpServers ?? []).map((m) => [m.id, m]));
  const mcpDiff = diffMap(mcpMap, prevState.mcpServers, prevState.tombstones.mcpServers);

  const channelsMap = new Map(Object.entries(normalized.backendChannels ?? {}));
  const channelsDiff = diffMap(channelsMap, prevState.backendChannels, prevState.tombstones.backendChannels);

  const diffStringSet = (
    current: readonly string[],
    baseline: Readonly<Record<string, number>>,
    prevTombs: Readonly<Record<string, number>> | undefined,
  ): { readonly timestamps: Record<string, number>; readonly tombstones: Record<string, number> } => {
    const curSet = new Set(current);
    const timestamps: Record<string, number> = {};
    const tombstones: Record<string, number> = { ...(prevTombs ?? {}) };
    for (const term of curSet) {
      const baseTs = baseline[term];
      const prevDel = tombstones[term];
      if (baseTs === undefined) {
        timestamps[term] = Math.max(nowMs, (prevDel ?? 0) + 1);
        if (prevDel !== undefined) delete tombstones[term];
      } else {
        timestamps[term] = baseTs;
      }
    }
    for (const [term, baseTs] of Object.entries(baseline)) {
      if (!curSet.has(term)) {
        tombstones[term] = Math.max(nowMs, baseTs + 1, tombstones[term] ?? 0);
      }
    }
    return { timestamps, tombstones };
  };

  const customTermsDiff = diffStringSet(
    normalized.privacyMasking?.customTerms ?? [],
    prevState.privacyCustomTerms,
    prevState.tombstones.privacyCustomTerms,
  );
  const neverMaskDiff = diffStringSet(
    normalized.privacyMasking?.neverMask ?? [],
    prevState.privacyNeverMask,
    prevState.tombstones.privacyNeverMask,
  );

  let providerSecretsDiff: { readonly timestamps: Record<string, number>; readonly tombstones: Record<string, number> } | undefined;
  let providerPoolTs: Record<string, Record<string, number>> | undefined;
  let providerPoolTombs: Record<string, Record<string, number>> | undefined;
  let accountSecretsTs: Record<string, Partial<Record<HaloSyncAccountSecretField, number>>> | undefined;
  let accountSecretsTombs: Record<string, Partial<Record<HaloSyncAccountSecretField, number>>> | undefined;

  if (normalized.includesSecrets) {
    const provSecMap = new Map(Object.entries(normalized.providerSecrets ?? {}));
    providerSecretsDiff = diffMap(provSecMap, prevState.providerSecrets, prevState.tombstones.providerSecrets);

    const poolPids = new Set<string>([
      ...Object.keys(normalized.providerPoolSecrets ?? {}),
      ...Object.keys(prevState.providerPoolSecrets),
      ...Object.keys(prevState.tombstones.providerPoolSecrets ?? {}),
    ]);
    const poolTsOut: Record<string, Record<string, number>> = {};
    const poolTombsOut: Record<string, Record<string, number>> = {};
    for (const pid of poolPids) {
      const curSlots = new Map(Object.entries(normalized.providerPoolSecrets?.[pid] ?? {}));
      const d = diffMap(
        curSlots,
        prevState.providerPoolSecrets[pid] ?? {},
        prevState.tombstones.providerPoolSecrets?.[pid],
      );
      if (Object.keys(d.timestamps).length > 0) poolTsOut[pid] = d.timestamps;
      if (Object.keys(d.tombstones).length > 0) poolTombsOut[pid] = d.tombstones;
    }
    providerPoolTs = poolTsOut;
    providerPoolTombs = poolTombsOut;

    const accIds = new Set<string>([
      ...Object.keys(normalized.accountSecrets ?? {}),
      ...Object.keys(prevState.accountSecrets),
      ...Object.keys(prevState.tombstones.accountSecrets ?? {}),
    ]);
    const accTsOut: Record<string, Partial<Record<HaloSyncAccountSecretField, number>>> = {};
    const accTombsOut: Record<string, Partial<Record<HaloSyncAccountSecretField, number>>> = {};
    for (const aid of accIds) {
      const curEntry = normalized.accountSecrets?.[aid];
      const baseEntry = prevState.accountSecrets[aid];
      const prevDelEntry = prevState.tombstones.accountSecrets?.[aid];
      const fieldTs: Partial<Record<HaloSyncAccountSecretField, number>> = {};
      const fieldTombs: Partial<Record<HaloSyncAccountSecretField, number>> = { ...(prevDelEntry ?? {}) };
      for (const field of ACCOUNT_SECRET_FIELDS) {
        const curVal = curEntry?.[field];
        const base = baseEntry?.[field];
        const prevDel = fieldTombs[field];
        if (curVal !== undefined) {
          const hash = hashSyncValue(curVal);
          if (!base || base.hash !== hash) {
            fieldTs[field] = Math.max(nowMs, (base?.updatedAt ?? 0) + 1, (prevDel ?? 0) + 1);
            if (prevDel !== undefined) delete fieldTombs[field];
          } else {
            fieldTs[field] = base.updatedAt;
          }
        } else if (base) {
          fieldTombs[field] = Math.max(nowMs, base.updatedAt + 1, prevDel ?? 0);
        }
      }
      if (Object.keys(fieldTs).length > 0) accTsOut[aid] = fieldTs;
      if (Object.keys(fieldTombs).length > 0) accTombsOut[aid] = fieldTombs;
    }
    accountSecretsTs = accTsOut;
    accountSecretsTombs = accTombsOut;
  }

  const scalarsTs: Partial<Record<HaloSyncScalarField, number>> = {};
  const diffScalar = (field: HaloSyncScalarField, val: unknown): void => {
    if (val === undefined) return;
    const hash = hashSyncValue(val);
    const base = prevState.scalars[field];
    if (!base || base.hash !== hash) {
      scalarsTs[field] = Math.max(nowMs, (base?.updatedAt ?? 0) + 1);
    } else {
      scalarsTs[field] = base.updatedAt;
    }
  };
  diffScalar('accountAutomation', normalized.accountAutomation);
  if (normalized.privacyMasking !== undefined) {
    diffScalar('privacyMasking', privacyMaskingScalarPart(normalized.privacyMasking));
  }
  if (normalized.includesSecrets) {
    diffScalar('privacyHmacKey', normalized.privacyHmacKey);
  }
  diffScalar('usageBudget', normalized.usageBudget);
  diffScalar('streamContinuationEnabled', normalized.streamContinuationEnabled);
  diffScalar('protocolGatewayEnabled', normalized.protocolGatewayEnabled);

  const tombstones = compactTombstones({
    providers: providersDiff.tombstones,
    ...(providerSecretsDiff ? { providerSecrets: providerSecretsDiff.tombstones } : {}),
    ...(providerPoolTombs ? { providerPoolSecrets: providerPoolTombs } : {}),
    accounts: accountsDiff.tombstones,
    ...(accountSecretsTombs ? { accountSecrets: accountSecretsTombs } : {}),
    backendChannels: channelsDiff.tombstones,
    mcpServers: mcpDiff.tombstones,
    privacyCustomTerms: customTermsDiff.tombstones,
    privacyNeverMask: neverMaskDiff.tombstones,
  });

  const itemTimestamps = compactItemTimestamps({
    providers: providersDiff.timestamps,
    ...(providerSecretsDiff ? { providerSecrets: providerSecretsDiff.timestamps } : {}),
    ...(providerPoolTs ? { providerPoolSecrets: providerPoolTs } : {}),
    accounts: accountsDiff.timestamps,
    ...(accountSecretsTs ? { accountSecrets: accountSecretsTs } : {}),
    backendChannels: channelsDiff.timestamps,
    mcpServers: mcpDiff.timestamps,
    privacyCustomTerms: customTermsDiff.timestamps,
    privacyNeverMask: neverMaskDiff.timestamps,
    scalars: scalarsTs,
  });

  return {
    ...normalized,
    ...(tombstones ? { tombstones } : {}),
    ...(itemTimestamps ? { itemTimestamps } : {}),
  };
}

/** 推送前为负载中缺少条目时间戳的项补齐确定性初始时间戳，保证对端拉取后基线对齐。 */
export function stampSyncPayloadTimestamps(payload: HaloSyncPayload, nowMs: number = Date.now()): HaloSyncPayload {
  const normalized = normalizePayloadForStorage(payload);
  const existing = normalized.itemTimestamps;
  const fallbackTs = Math.max(1, normalized.exportedAt || nowMs);

  const stampIds = <T extends { readonly id: string }>(
    list: readonly T[] | undefined,
    prev: Readonly<Record<string, number>> | undefined,
  ): Record<string, number> | undefined => {
    if (!list || list.length === 0) return undefined;
    const out: Record<string, number> = {};
    for (const item of list) {
      const ts = prev?.[item.id];
      out[item.id] = isValidTs(ts) && ts > 0 ? ts : fallbackTs;
    }
    return out;
  };

  const stampKeys = (
    rec: Readonly<Record<string, unknown>> | undefined,
    prev: Readonly<Record<string, number>> | undefined,
  ): Record<string, number> | undefined => {
    if (!rec) return undefined;
    const keys = Object.keys(rec);
    if (keys.length === 0) return undefined;
    const out: Record<string, number> = {};
    for (const k of keys) {
      const ts = prev?.[k];
      out[k] = isValidTs(ts) && ts > 0 ? ts : fallbackTs;
    }
    return out;
  };

  let providerPoolSecrets: Record<string, Record<string, number>> | undefined;
  if (normalized.includesSecrets && normalized.providerPoolSecrets) {
    const out: Record<string, Record<string, number>> = {};
    for (const [pid, slots] of Object.entries(normalized.providerPoolSecrets)) {
      const stamped = stampKeys(slots, existing?.providerPoolSecrets?.[pid]);
      if (stamped) out[pid] = stamped;
    }
    if (Object.keys(out).length > 0) providerPoolSecrets = out;
  }

  let accountSecrets: Record<string, Partial<Record<HaloSyncAccountSecretField, number>>> | undefined;
  if (normalized.includesSecrets && normalized.accountSecrets) {
    const out: Record<string, Partial<Record<HaloSyncAccountSecretField, number>>> = {};
    for (const [aid, sec] of Object.entries(normalized.accountSecrets)) {
      const bucket: Partial<Record<HaloSyncAccountSecretField, number>> = {};
      for (const field of ACCOUNT_SECRET_FIELDS) {
        if (sec[field] === undefined) continue;
        const ts = existing?.accountSecrets?.[aid]?.[field];
        bucket[field] = isValidTs(ts) && ts > 0 ? ts : fallbackTs;
      }
      if (Object.keys(bucket).length > 0) out[aid] = bucket;
    }
    if (Object.keys(out).length > 0) accountSecrets = out;
  }

  const stampStrings = (
    items: readonly string[] | undefined,
    prev: Readonly<Record<string, number>> | undefined,
  ): Record<string, number> | undefined => {
    if (!items || items.length === 0) return undefined;
    const out: Record<string, number> = {};
    for (const item of items) {
      const ts = prev?.[item];
      out[item] = isValidTs(ts) && ts > 0 ? ts : fallbackTs;
    }
    return out;
  };

  const scalars: Partial<Record<HaloSyncScalarField, number>> = {};
  const stampScalar = (field: HaloSyncScalarField, present: boolean): void => {
    if (!present) return;
    const ts = existing?.scalars?.[field];
    scalars[field] = isValidTs(ts) && ts > 0 ? ts : fallbackTs;
  };
  stampScalar('accountAutomation', normalized.accountAutomation !== undefined);
  stampScalar('privacyMasking', normalized.privacyMasking !== undefined);
  stampScalar('privacyHmacKey', normalized.includesSecrets && normalized.privacyHmacKey !== undefined);
  stampScalar('usageBudget', normalized.usageBudget !== undefined);
  stampScalar('streamContinuationEnabled', normalized.streamContinuationEnabled !== undefined);
  stampScalar('protocolGatewayEnabled', normalized.protocolGatewayEnabled !== undefined);

  const itemTimestamps = compactItemTimestamps({
    providers: stampIds(normalized.providers, existing?.providers),
    ...(normalized.includesSecrets
      ? {
          providerSecrets: stampKeys(normalized.providerSecrets, existing?.providerSecrets),
          ...(providerPoolSecrets ? { providerPoolSecrets } : {}),
          ...(accountSecrets ? { accountSecrets } : {}),
        }
      : {}),
    accounts: stampIds(normalized.accounts, existing?.accounts),
    backendChannels: stampKeys(normalized.backendChannels, existing?.backendChannels),
    mcpServers: stampIds(normalized.mcpServers, existing?.mcpServers),
    privacyCustomTerms: stampStrings(normalized.privacyMasking?.customTerms, existing?.privacyCustomTerms),
    privacyNeverMask: stampStrings(normalized.privacyMasking?.neverMask, existing?.privacyNeverMask),
    scalars,
  });

  return {
    ...normalized,
    ...(itemTimestamps ? { itemTimestamps } : {}),
  };
}

/** 从已生效的同步负载构建下一份单端持久化基线（绝不写入任何明文密钥，仅记录内容哈希）。 */
export function buildLocalSyncStateFromPayload(
  payload: HaloSyncPayload,
  targetKey: string,
  envelopeSha256: string | undefined,
  prevState: LocalConfigSyncState | undefined,
  nowMs: number = Date.now(),
): LocalConfigSyncState {
  const stamped = stampSyncPayloadTimestamps(payload, nowMs);
  const fallbackTs = Math.max(1, stamped.exportedAt || nowMs);
  const sameTarget = prevState && prevState.targetKey === targetKey ? prevState : undefined;

  const toEntryMap = <T extends { readonly id: string }>(
    list: readonly T[] | undefined,
    tsMap: Readonly<Record<string, number>> | undefined,
  ): Record<string, SyncBaselineEntry> => {
    const out: Record<string, SyncBaselineEntry> = {};
    for (const item of list ?? []) {
      const ts = tsMap?.[item.id];
      out[item.id] = { hash: hashSyncValue(item), updatedAt: isValidTs(ts) && ts > 0 ? ts : fallbackTs };
    }
    return out;
  };

  const toRecordEntryMap = (
    rec: Readonly<Record<string, unknown>> | undefined,
    tsMap: Readonly<Record<string, number>> | undefined,
  ): Record<string, SyncBaselineEntry> => {
    const out: Record<string, SyncBaselineEntry> = {};
    for (const [k, v] of Object.entries(rec ?? {})) {
      const ts = tsMap?.[k];
      out[k] = { hash: hashSyncValue(v), updatedAt: isValidTs(ts) && ts > 0 ? ts : fallbackTs };
    }
    return out;
  };

  let providerSecrets: Record<string, SyncBaselineEntry>;
  let providerPoolSecrets: Record<string, Record<string, SyncBaselineEntry>>;
  let accountSecrets: Record<string, Partial<Record<HaloSyncAccountSecretField, SyncBaselineEntry>>>;

  if (stamped.includesSecrets) {
    providerSecrets = toRecordEntryMap(stamped.providerSecrets, stamped.itemTimestamps?.providerSecrets);
    providerPoolSecrets = {};
    for (const [pid, slots] of Object.entries(stamped.providerPoolSecrets ?? {})) {
      const entries = toRecordEntryMap(slots, stamped.itemTimestamps?.providerPoolSecrets?.[pid]);
      if (Object.keys(entries).length > 0) providerPoolSecrets[pid] = entries;
    }
    accountSecrets = {};
    for (const [aid, sec] of Object.entries(stamped.accountSecrets ?? {})) {
      const bucket: Partial<Record<HaloSyncAccountSecretField, SyncBaselineEntry>> = {};
      for (const field of ACCOUNT_SECRET_FIELDS) {
        if (sec[field] === undefined) continue;
        const ts = stamped.itemTimestamps?.accountSecrets?.[aid]?.[field];
        bucket[field] = { hash: hashSyncValue(sec[field]), updatedAt: isValidTs(ts) && ts > 0 ? ts : fallbackTs };
      }
      if (Object.keys(bucket).length > 0) accountSecrets[aid] = bucket;
    }
  } else {
    // 关闭同步密钥时保留历史密钥基线，避免下次开启时误判
    providerSecrets = sameTarget ? { ...sameTarget.providerSecrets } : {};
    providerPoolSecrets = sameTarget
      ? Object.fromEntries(Object.entries(sameTarget.providerPoolSecrets).map(([k, v]) => [k, { ...v }]))
      : {};
    accountSecrets = sameTarget
      ? Object.fromEntries(Object.entries(sameTarget.accountSecrets).map(([k, v]) => [k, { ...v }]))
      : {};
  }

  const scalars: Partial<Record<HaloSyncScalarField, SyncBaselineEntry>> = {};
  const setScalar = (field: HaloSyncScalarField, val: unknown): void => {
    if (val === undefined) return;
    const ts = stamped.itemTimestamps?.scalars?.[field];
    scalars[field] = { hash: hashSyncValue(val), updatedAt: isValidTs(ts) && ts > 0 ? ts : fallbackTs };
  };
  setScalar('accountAutomation', stamped.accountAutomation);
  if (stamped.privacyMasking !== undefined) {
    setScalar('privacyMasking', privacyMaskingScalarPart(stamped.privacyMasking));
  }
  if (stamped.includesSecrets) {
    setScalar('privacyHmacKey', stamped.privacyHmacKey);
  } else if (sameTarget?.scalars.privacyHmacKey) {
    scalars.privacyHmacKey = sameTarget.scalars.privacyHmacKey;
  }
  setScalar('usageBudget', stamped.usageBudget);
  setScalar('streamContinuationEnabled', stamped.streamContinuationEnabled);
  setScalar('protocolGatewayEnabled', stamped.protocolGatewayEnabled);

  const privacyCustomTerms: Record<string, number> = {};
  for (const term of stamped.privacyMasking?.customTerms ?? []) {
    const ts = stamped.itemTimestamps?.privacyCustomTerms?.[term];
    privacyCustomTerms[term] = isValidTs(ts) && ts > 0 ? ts : fallbackTs;
  }
  const privacyNeverMask: Record<string, number> = {};
  for (const term of stamped.privacyMasking?.neverMask ?? []) {
    const ts = stamped.itemTimestamps?.privacyNeverMask?.[term];
    privacyNeverMask[term] = isValidTs(ts) && ts > 0 ? ts : fallbackTs;
  }

  const nextTombstones = compactTombstones({
    ...stamped.tombstones,
    ...(!stamped.includesSecrets && sameTarget?.tombstones.providerSecrets
      ? { providerSecrets: sameTarget.tombstones.providerSecrets }
      : {}),
    ...(!stamped.includesSecrets && sameTarget?.tombstones.providerPoolSecrets
      ? { providerPoolSecrets: sameTarget.tombstones.providerPoolSecrets }
      : {}),
    ...(!stamped.includesSecrets && sameTarget?.tombstones.accountSecrets
      ? { accountSecrets: sameTarget.tombstones.accountSecrets }
      : {}),
  }) ?? {};

  return {
    version: 1,
    targetKey,
    ...(envelopeSha256 ? { lastSyncedEnvelopeSha256: envelopeSha256 } : {}),
    initialized: true,
    providers: toEntryMap(stamped.providers, stamped.itemTimestamps?.providers),
    providerSecrets,
    providerPoolSecrets,
    accounts: toEntryMap(stamped.accounts, stamped.itemTimestamps?.accounts),
    accountSecrets,
    backendChannels: toRecordEntryMap(stamped.backendChannels, stamped.itemTimestamps?.backendChannels),
    mcpServers: toEntryMap(stamped.mcpServers, stamped.itemTimestamps?.mcpServers),
    privacyCustomTerms,
    privacyNeverMask,
    scalars,
    tombstones: nextTombstones,
  };
}

/** 检测新合并结果中是否包含此前基线未见过的新删除记录（例如跨端删除了密钥或服务商，需要清理本地残留凭据）。 */
export function hasNewSyncTombstones(
  prev: HaloSyncTombstones | undefined,
  next: HaloSyncTombstones | undefined,
): boolean {
  if (!next) return false;
  const hasNewerFlat = (
    p: Readonly<Record<string, number>> | undefined,
    n: Readonly<Record<string, number>> | undefined,
  ): boolean => {
    if (!n) return false;
    for (const [k, ts] of Object.entries(n)) {
      const prevTs = p?.[k];
      if (prevTs === undefined || ts > prevTs) return true;
    }
    return false;
  };
  if (
    hasNewerFlat(prev?.providers, next.providers) ||
    hasNewerFlat(prev?.providerSecrets, next.providerSecrets) ||
    hasNewerFlat(prev?.accounts, next.accounts) ||
    hasNewerFlat(prev?.backendChannels, next.backendChannels) ||
    hasNewerFlat(prev?.mcpServers, next.mcpServers) ||
    hasNewerFlat(prev?.privacyCustomTerms, next.privacyCustomTerms) ||
    hasNewerFlat(prev?.privacyNeverMask, next.privacyNeverMask)
  ) {
    return true;
  }
  if (next.providerPoolSecrets) {
    for (const [pid, slots] of Object.entries(next.providerPoolSecrets)) {
      if (hasNewerFlat(prev?.providerPoolSecrets?.[pid], slots)) return true;
    }
  }
  if (next.accountSecrets) {
    for (const [aid, fields] of Object.entries(next.accountSecrets)) {
      if (hasNewerFlat(prev?.accountSecrets?.[aid] as Record<string, number> | undefined, fields as Record<string, number>)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 基于本机共享目录的零知识加密存储适配器（实现 `RemoteStorageAdapter`）：
 * - 免去配置第三方 WebDAV / Google Drive / GCS，直接将 `AES-256-GCM` 密文信封原子写入 `<sharedDir>/<fileName>`；
 * - 读写走 `withFileLock` + `atomicWriteFileWithRetry`，兼容 Windows 句柄竞争与多进程并发。
 */
export function createLocalSharedSyncAdapter(sharedDir: string): RemoteStorageAdapter {
  const safeLeaf = (rawName: string): string => {
    const cleaned = basename(rawName.replace(/\\/gu, '/')).trim();
    if (!cleaned || cleaned === '.' || cleaned === '..') {
      throw new Error(`Invalid local sync file name: ${rawName}`);
    }
    return cleaned;
  };

  return {
    async list(_dirPath: string) {
      await mkdir(sharedDir, { recursive: true });
      const names = await readdir(sharedDir).catch(() => [] as string[]);
      const items = [];
      for (const name of names) {
        if (name.startsWith('.') || name.endsWith('.lock') || name.endsWith('.tmp')) continue;
        const full = join(sharedDir, name);
        const st = await stat(full).catch(() => undefined);
        if (!st || !st.isFile()) continue;
        items.push({
          id: name,
          name,
          path: name,
          kind: 'file' as const,
          size: st.size,
          modifiedAt: st.mtimeMs,
        });
      }
      return {
        dirPath: '',
        breadcrumbs: [{ id: '', label: 'Local Shared' }],
        items,
      };
    },
    async read(_entryId: string, path: string) {
      const leaf = safeLeaf(path);
      const bytes = await readFile(join(sharedDir, leaf));
      return { bytes, mimeType: 'application/json' };
    },
    async upload(_dirPath: string, name: string, bytes: Buffer) {
      const leaf = safeLeaf(name);
      const target = join(sharedDir, leaf);
      await withFileLock(target, async () => {
        await atomicWriteFileWithRetry(target, bytes.toString('utf8'));
      });
    },
    async delete(_entryId: string, path: string) {
      const leaf = safeLeaf(path);
      await rm(join(sharedDir, leaf), { force: true });
    },
    async mkdir() {
      await mkdir(sharedDir, { recursive: true });
    },
    async test() {
      await mkdir(sharedDir, { recursive: true });
    },
  };
}

/** 加密并推送配置快照至远端存储（WebDAV / GCS / Google Drive / 本机共享目录）。 */
export async function pushEncryptedConfigSync(
  adapter: RemoteStorageAdapter,
  payload: HaloSyncPayload,
  passphrase: string,
  opts?: { readonly remoteFileName?: string },
): Promise<{ readonly fileName: string; readonly bytes: number; readonly syncedAt: number; readonly sha256: string }> {
  const fileName = sanitizeSyncFileName(opts?.remoteFileName);
  const envelope = await encryptSyncBundleAsync(payload, passphrase);
  const encoded = Buffer.from(JSON.stringify(envelope, null, 2), 'utf8');
  await adapter.upload('', fileName, encoded, 'application/json');
  return {
    fileName,
    bytes: encoded.byteLength,
    syncedAt: Date.now(),
    sha256: envelope.sha256,
  };
}

/** 从远端存储拉取并解密配置快照。 */
export async function pullEncryptedConfigSync(
  adapter: RemoteStorageAdapter,
  passphrase: string,
  opts?: { readonly remoteFileName?: string },
): Promise<{ readonly payload: HaloSyncPayload; readonly syncedAt: number; readonly sha256: string }> {
  const fileName = sanitizeSyncFileName(opts?.remoteFileName);
  const listed = await adapter.list('');
  const matches = listed.items.filter(
    (item) =>
      item.kind === 'file' &&
      (item.name === fileName || item.path === fileName || item.path.endsWith(`/${fileName}`)),
  );
  matches.sort((a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0));
  const entry = matches[0];
  if (!entry) {
    throw new Error(`Remote sync bundle not found: ${fileName}`);
  }
  const downloaded = await adapter.read(entry.id, entry.path);
  const payload = await decryptSyncBundleAsync(downloaded.bytes, passphrase);
  let sha256 = createHash('sha256').update(downloaded.bytes).digest('hex');
  try {
    const env = JSON.parse(downloaded.bytes.toString('utf8')) as { sha256?: unknown };
    if (typeof env.sha256 === 'string' && env.sha256) sha256 = env.sha256;
  } catch {
    // ignore
  }
  return {
    payload,
    syncedAt: Date.now(),
    sha256,
  };
}
