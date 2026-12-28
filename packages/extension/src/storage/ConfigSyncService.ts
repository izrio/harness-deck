/**
 * 跨设备零知识加密配置同步服务（依托 Halo 现有 `RemoteStorageAdapter`：WebDAV / GCS / Google Drive）。
 *
 * 安全设计：
 * - 端侧使用 `scrypt`（N=16384, r=8, p=1）从用户口令派生 256-bit 密钥，并用 `AES-256-GCM` + AAD 认证加密；
 * - 远端仅存储密文信封（`halo-config-sync` v1）与密文 SHA-256 校验和，云端无法窥视配置或密钥；
 * - 当 `includesSecrets === false` 时强制剥离全部敏感凭据（`providerSecrets`、`accountSecrets`、`privacyHmacKey`）。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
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

export const CONFIG_SYNC_STORAGE_KEY = 'harnessDeck.configSync';
export const CONFIG_SYNC_PASSPHRASE_SECRET_KEY = 'harnessDeck.configSync.passphrase';
export const DEFAULT_CONFIG_SYNC_FILE = 'halo-sync-bundle.enc.json';
export const CONFIG_SYNC_BUNDLE_VERSION = 1;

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

export interface HaloSyncPayload {
  readonly version: 1;
  readonly exportedAt: number;
  readonly includesSecrets: boolean;
  readonly providers?: readonly ProviderConfig[];
  readonly providerSecrets?: Readonly<Record<string, string>>;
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

/** 当 `includesSecrets` 为 `false` 时剥离全部敏感凭据字段，确保密文包中绝不携带明文密钥。 */
export function stripSecretsFromSyncPayload(payload: HaloSyncPayload): HaloSyncPayload {
  const {
    providerSecrets: _providerSecrets,
    accountSecrets: _accountSecrets,
    privacyHmacKey: _privacyHmacKey,
    ...rest
  } = payload;
  return {
    ...rest,
    version: CONFIG_SYNC_BUNDLE_VERSION,
    includesSecrets: false,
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

function mergeById<T extends { readonly id: string }>(
  local: readonly T[] | undefined,
  remote: readonly T[] | undefined,
): T[] | undefined {
  if (local === undefined && remote === undefined) return undefined;
  const byId = new Map<string, T>();
  for (const item of local ?? []) {
    byId.set(item.id, item);
  }
  for (const item of remote ?? []) {
    byId.set(item.id, item);
  }
  return Array.from(byId.values());
}

function mergeStringRecord(
  local: Readonly<Record<string, string>> | undefined,
  remote: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (local === undefined && remote === undefined) return undefined;
  return {
    ...(local ?? {}),
    ...(remote ?? {}),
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

function mergeAccountSecrets(
  local: Readonly<Record<string, HaloSyncAccountSecret>> | undefined,
  remote: Readonly<Record<string, HaloSyncAccountSecret>> | undefined,
): Record<string, HaloSyncAccountSecret> | undefined {
  if (local === undefined && remote === undefined) return undefined;
  const out = local ? cloneAccountSecrets(local) : {};
  for (const [id, remoteEntry] of Object.entries(remote ?? {})) {
    const prev = out[id];
    out[id] = {
      ...(prev ?? {}),
      ...(remoteEntry.apiKey !== undefined ? { apiKey: remoteEntry.apiKey } : {}),
      ...(remoteEntry.usageCookie !== undefined ? { usageCookie: remoteEntry.usageCookie } : {}),
      ...(remoteEntry.slotRaw !== undefined ? { slotRaw: remoteEntry.slotRaw } : {}),
    };
  }
  return out;
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function mergePrivacyMasking(
  local: PrivacyMaskingConfig | undefined,
  remote: PrivacyMaskingConfig | undefined,
): PrivacyMaskingConfig | undefined {
  if (local === undefined) return remote;
  if (remote === undefined) return local;
  return {
    ...local,
    ...remote,
    customTerms: dedupeStrings([...local.customTerms, ...remote.customTerms]),
    neverMask: dedupeStrings([...local.neverMask, ...remote.neverMask]),
  };
}

/**
 * 合并本地与远端配置同步负载：
 * - `'overwrite'`：远端存在的配置分区直接覆盖本地，远端未提供的分区保留本地。
 * - `'merge'`：按 `id` / `backendId` 合并列表与字典（远端补充缺失项或更新同 id 项，不误删本地独有条目）。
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
      remote.includesSecrets || (local.includesSecrets && (providerSecrets || accountSecrets || privacyHmacKey)),
    );

    return {
      version: CONFIG_SYNC_BUNDLE_VERSION,
      exportedAt,
      includesSecrets,
      ...(providers !== undefined ? { providers } : {}),
      ...(providerSecrets !== undefined ? { providerSecrets } : {}),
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
    };
  }

  const providers = mergeById(local.providers, remote.providers);
  const providerSecrets = mergeStringRecord(local.providerSecrets, remote.providerSecrets);
  const accounts = mergeById(local.accounts, remote.accounts);
  const accountSecrets = mergeAccountSecrets(local.accountSecrets, remote.accountSecrets);
  const backendChannels =
    local.backendChannels === undefined && remote.backendChannels === undefined
      ? undefined
      : {
          ...(local.backendChannels ?? {}),
          ...(remote.backendChannels ?? {}),
        };
  const accountAutomation =
    local.accountAutomation && remote.accountAutomation
      ? { ...local.accountAutomation, ...remote.accountAutomation }
      : (remote.accountAutomation ?? local.accountAutomation);
  const privacyMasking = mergePrivacyMasking(local.privacyMasking, remote.privacyMasking);
  const privacyHmacKey = remote.privacyHmacKey ?? local.privacyHmacKey;
  const usageBudget =
    local.usageBudget && remote.usageBudget
      ? { ...local.usageBudget, ...remote.usageBudget }
      : (remote.usageBudget ?? local.usageBudget);
  const mcpServers = mergeById(local.mcpServers, remote.mcpServers);
  const streamContinuationEnabled =
    remote.streamContinuationEnabled !== undefined ? remote.streamContinuationEnabled : local.streamContinuationEnabled;
  const protocolGatewayEnabled =
    remote.protocolGatewayEnabled !== undefined ? remote.protocolGatewayEnabled : local.protocolGatewayEnabled;
  const includesSecrets = Boolean(local.includesSecrets || remote.includesSecrets);

  return {
    version: CONFIG_SYNC_BUNDLE_VERSION,
    exportedAt,
    includesSecrets,
    ...(providers !== undefined ? { providers } : {}),
    ...(providerSecrets !== undefined ? { providerSecrets } : {}),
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
  };
}

/** 加密并推送配置快照至远端存储（WebDAV / GCS / Google Drive）。 */
export async function pushEncryptedConfigSync(
  adapter: RemoteStorageAdapter,
  payload: HaloSyncPayload,
  passphrase: string,
  opts?: { readonly remoteFileName?: string },
): Promise<{ readonly fileName: string; readonly bytes: number; readonly syncedAt: number }> {
  const fileName = sanitizeSyncFileName(opts?.remoteFileName);
  const envelope = await encryptSyncBundleAsync(payload, passphrase);
  const encoded = Buffer.from(JSON.stringify(envelope, null, 2), 'utf8');
  await adapter.upload('', fileName, encoded, 'application/json');
  return {
    fileName,
    bytes: encoded.byteLength,
    syncedAt: Date.now(),
  };
}

/** 从远端存储拉取并解密配置快照。 */
export async function pullEncryptedConfigSync(
  adapter: RemoteStorageAdapter,
  passphrase: string,
  opts?: { readonly remoteFileName?: string },
): Promise<{ readonly payload: HaloSyncPayload; readonly syncedAt: number }> {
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
  return {
    payload,
    syncedAt: Date.now(),
  };
}
