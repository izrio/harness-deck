/**
 * 远程 WebSocket / 自建 Relay 应用层端到端加密（E2EE）模块：
 * - 基于标准 WebCrypto API（`globalThis.crypto.subtle`），Node 20+ 与现代浏览器零依赖同构；
 * - 配对时使用 ECDH P-256 + HKDF-SHA256（盐绑定一次性配对码）派生每设备独立 AES-256-GCM 会话密钥，
 *   Relay 服务器无法解密也无法中间人篡改业务帧；
 * - WebSocket 载荷采用 `{ type: 'e2ee', v: 1, kid, iv, ct, seq? }` 认证加密信封并绑定传输方向与序号 AAD。
 */

export interface E2eeEnvelope {
  readonly type: 'e2ee';
  readonly v: 1;
  readonly kid: string;
  readonly iv: string;
  readonly ct: string;
  /** 可选的单调递增连接内消息序号（绑定进 AES-GCM AAD 防重放）。 */
  readonly seq?: number;
}

/** 兼容 DOM `CryptoKey` 与 Node `webcrypto.CryptoKey` 的跨端类型。 */
export interface E2eeCryptoKey {
  readonly type: string;
  readonly extractable: boolean;
  readonly usages: readonly string[];
}

interface SubtleLike {
  digest(algorithm: string, data: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer>;
  generateKey(
    algorithm: { readonly name: 'ECDH'; readonly namedCurve: 'P-256' },
    extractable: boolean,
    keyUsages: readonly string[],
  ): Promise<{ readonly publicKey: E2eeCryptoKey; readonly privateKey: E2eeCryptoKey }>;
  exportKey(format: 'raw', key: E2eeCryptoKey): Promise<ArrayBuffer>;
  importKey(
    format: 'raw',
    keyData: Uint8Array<ArrayBuffer> | ArrayBuffer,
    algorithm: string | { readonly name: string; readonly namedCurve?: string },
    extractable: boolean,
    keyUsages: readonly string[],
  ): Promise<E2eeCryptoKey>;
  deriveBits(
    algorithm:
      | { readonly name: 'ECDH'; readonly public: E2eeCryptoKey }
      | {
          readonly name: 'HKDF';
          readonly hash: 'SHA-256';
          readonly salt: Uint8Array<ArrayBuffer>;
          readonly info: Uint8Array<ArrayBuffer>;
        },
    baseKey: E2eeCryptoKey,
    length: number,
  ): Promise<ArrayBuffer>;
  encrypt(
    algorithm: {
      readonly name: 'AES-GCM';
      readonly iv: Uint8Array<ArrayBuffer>;
      readonly additionalData: Uint8Array<ArrayBuffer>;
    },
    key: E2eeCryptoKey,
    data: Uint8Array<ArrayBuffer>,
  ): Promise<ArrayBuffer>;
  decrypt(
    algorithm: {
      readonly name: 'AES-GCM';
      readonly iv: Uint8Array<ArrayBuffer>;
      readonly additionalData: Uint8Array<ArrayBuffer>;
    },
    key: E2eeCryptoKey,
    data: Uint8Array<ArrayBuffer>,
  ): Promise<ArrayBuffer>;
}

interface GlobalCryptoLike {
  readonly subtle?: SubtleLike;
  getRandomValues(array: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer>;
}

export interface E2eeKeyPair {
  readonly privateKey: E2eeCryptoKey;
  readonly publicKeyB64: string;
}

export interface DerivedE2eeKey {
  readonly key: E2eeCryptoKey;
  readonly rawKeyB64: string;
  readonly fingerprint: string;
}

const E2EE_INFO = 'halo-e2ee-v1';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getGlobalCrypto(): GlobalCryptoLike {
  const c = (globalThis as { crypto?: GlobalCryptoLike }).crypto;
  if (!c?.subtle) {
    throw new Error('WebCrypto SubtleCrypto is unavailable in this environment');
  }
  return c;
}

function getSubtle(): SubtleLike {
  return getGlobalCrypto().subtle!;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64url');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

export function base64UrlToBytes(b64: string): Uint8Array<ArrayBuffer> {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64url');
    const copy = new Uint8Array(new ArrayBuffer(buf.byteLength));
    copy.set(buf);
    return copy;
  }
  const normalized = b64.replace(/-/gu, '+').replace(/_/gu, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const bin = atob(normalized + '='.repeat(padLen));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function utf8Bytes(str: string): Uint8Array<ArrayBuffer> {
  const encoded = textEncoder.encode(str);
  if (encoded.buffer instanceof ArrayBuffer) {
    return encoded as Uint8Array<ArrayBuffer>;
  }
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

/** 计算密钥的可读 SHA-256 指纹（`XXXX-XXXX-XXXX-XXXX`）。 */
export async function computeE2eeFingerprint(rawKeyBytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await getSubtle().digest('SHA-256', rawKeyBytes));
  const hex = Array.from(digest.slice(0, 8))
    .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
    .join('');
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

/** 生成临时 ECDH P-256 密钥对，导出未压缩原始公钥（base64url）。 */
export async function generateE2eeKeyPair(): Promise<E2eeKeyPair> {
  const subtle = getSubtle();
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const rawPub = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  return {
    privateKey: pair.privateKey,
    publicKeyB64: bytesToBase64Url(rawPub),
  };
}

/** 通过 ECDH P-256 + HKDF-SHA256（盐绑定配对码）派生 AES-256-GCM 共享密钥。 */
export async function deriveE2eeSessionKey(opts: {
  readonly privateKey: E2eeCryptoKey;
  readonly peerPublicKeyB64: string;
  readonly salt: string;
}): Promise<DerivedE2eeKey> {
  const subtle = getSubtle();
  const peerPubBytes = base64UrlToBytes(opts.peerPublicKeyB64);
  const peerKey = await subtle.importKey('raw', peerPubBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const sharedBits = await subtle.deriveBits({ name: 'ECDH', public: peerKey }, opts.privateKey, 256);
  const hkdfBase = await subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveBits']);
  const aesBits = await subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: utf8Bytes(opts.salt),
      info: utf8Bytes(E2EE_INFO),
    },
    hkdfBase,
    256,
  );
  const rawKeyBytes = new Uint8Array(new ArrayBuffer(aesBits.byteLength));
  rawKeyBytes.set(new Uint8Array(aesBits));
  const key = await subtle.importKey('raw', rawKeyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  const fingerprint = await computeE2eeFingerprint(rawKeyBytes);
  return {
    key,
    rawKeyB64: bytesToBase64Url(rawKeyBytes),
    fingerprint,
  };
}

/** 从持久化的 base64url 原始字节恢复 AES-256-GCM 密钥。 */
export async function importE2eeRawKey(rawKeyB64: string): Promise<E2eeCryptoKey> {
  const raw = base64UrlToBytes(rawKeyB64);
  return getSubtle().importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** 类型守卫：判断一个解析后的 JSON 对象是否为 E2EE 密文信封。 */
export function isE2eeEnvelope(value: unknown): value is E2eeEnvelope {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<E2eeEnvelope>;
  if (v.seq !== undefined && (typeof v.seq !== 'number' || !Number.isSafeInteger(v.seq) || v.seq < 0)) {
    return false;
  }
  return (
    v.type === 'e2ee' &&
    v.v === 1 &&
    typeof v.kid === 'string' &&
    v.kid.length > 0 &&
    typeof v.iv === 'string' &&
    v.iv.length > 0 &&
    typeof v.ct === 'string' &&
    v.ct.length > 0
  );
}

function buildEnvelopeAad(aad: 'h2w' | 'w2h', kid: string, seq: number | undefined): Uint8Array<ArrayBuffer> {
  return utf8Bytes(seq !== undefined ? `${E2EE_INFO}:${aad}:${kid}:${seq}` : `${E2EE_INFO}:${aad}:${kid}`);
}

/** 使用 AES-256-GCM + 随机 96-bit IV + 方向（及可选序号）AAD 加密明文字符串。 */
export async function encryptE2eeEnvelope(
  key: E2eeCryptoKey,
  plaintext: string,
  opts: { readonly kid: string; readonly aad: 'h2w' | 'w2h'; readonly seq?: number },
): Promise<E2eeEnvelope> {
  if (opts.seq !== undefined && (!Number.isSafeInteger(opts.seq) || opts.seq < 0)) {
    throw new Error('E2EE envelope seq must be a non-negative safe integer');
  }
  const iv = new Uint8Array(new ArrayBuffer(12));
  getGlobalCrypto().getRandomValues(iv);
  const ctBuf = await getSubtle().encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: buildEnvelopeAad(opts.aad, opts.kid, opts.seq),
    },
    key,
    utf8Bytes(plaintext),
  );
  return {
    type: 'e2ee',
    v: 1,
    kid: opts.kid,
    iv: bytesToBase64Url(iv),
    ct: bytesToBase64Url(new Uint8Array(ctBuf)),
    ...(opts.seq !== undefined ? { seq: opts.seq } : {}),
  };
}

/** 解密 AES-256-GCM E2EE 密文信封并校验完整性标签与方向（及可选序号）AAD。 */
export async function decryptE2eeEnvelope(
  key: E2eeCryptoKey,
  envelope: E2eeEnvelope,
  opts: { readonly aad: 'h2w' | 'w2h' },
): Promise<string> {
  const iv = base64UrlToBytes(envelope.iv);
  const ct = base64UrlToBytes(envelope.ct);
  const ptBuf = await getSubtle().decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: buildEnvelopeAad(opts.aad, envelope.kid, envelope.seq),
    },
    key,
    ct,
  );
  return textDecoder.decode(ptBuf);
}
