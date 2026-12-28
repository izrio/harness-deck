/**
 * 跨端轻量帧内压缩工具（Node 20+ 与现代浏览器 Webview 零依赖同构）：
 * - 优先使用原生 Web Streams API（`CompressionStream` / `DecompressionStream`），并在 Node 下回退 `node:zlib`
 * - 仅当明文字节数达到阈值（默认 `1024` 字节）且压缩信封确实更小时才启用压缩
 * - 解压过程实时累计字节数，超过上限（默认 `8 MiB`）立即中止流以防御 Zip Bomb
 * - 确定性信封格式 `{ compressed: true, alg: 'deflate-raw' | 'gzip', data: base64 }`，完全兼容旧版未压缩帧
 */

export type RelayCompressionAlgorithm = 'deflate-raw' | 'gzip';

export interface CompressedRelayEnvelope {
  readonly compressed: true;
  readonly alg: RelayCompressionAlgorithm;
  readonly data: string;
}

export interface RelayByteCodec {
  compress(bytes: Uint8Array<ArrayBuffer>, alg: RelayCompressionAlgorithm): Promise<Uint8Array<ArrayBuffer>>;
  decompress(
    bytes: Uint8Array<ArrayBuffer>,
    alg: RelayCompressionAlgorithm,
    maxBytes: number,
  ): Promise<Uint8Array<ArrayBuffer>>;
}

export interface RelayCompressionOptions {
  /** 触发压缩的最小 UTF-8 字节阈值（默认 `1024`）。 */
  readonly thresholdBytes?: number;
  /** 压缩算法（默认 `'deflate-raw'`）。 */
  readonly algorithm?: RelayCompressionAlgorithm;
  /** 可选自定义编解码器（供测试或无 Web Streams 环境注入）。 */
  readonly codec?: RelayByteCodec;
}

export interface RelayDecompressionOptions {
  /** 最大允许解压输出字节数（防 Zip Bomb，默认 `8 * 1024 * 1024`）。 */
  readonly maxDecompressedBytes?: number;
  /** 可选自定义编解码器（供测试或无 Web Streams 环境注入）。 */
  readonly codec?: RelayByteCodec;
}

export const DEFAULT_COMPRESSION_THRESHOLD_BYTES = 1024;
export const DEFAULT_MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024;
export const DEFAULT_RELAY_COMPRESSION_ALGORITHM: RelayCompressionAlgorithm = 'deflate-raw';

export class RelayDecompressionLimitError extends Error {
  readonly limitBytes: number;
  readonly observedBytes: number;

  constructor(limitBytes: number, observedBytes: number) {
    super(`Relay payload decompressed size (${observedBytes} bytes) exceeds limit (${limitBytes} bytes)`);
    this.name = 'RelayDecompressionLimitError';
    this.limitBytes = limitBytes;
    this.observedBytes = observedBytes;
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

function copyToArrayBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

function concatBytes(chunks: readonly Uint8Array[], totalLength: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function encodeBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength)));
  }
  return btoa(binary);
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

function decodeBase64Strict(base64: string): Uint8Array<ArrayBuffer> {
  if (base64.length > 0 && !BASE64_RE.test(base64)) {
    throw new Error('Invalid base64 payload in compressed relay envelope');
  }
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(base64, 'base64');
    return copyToArrayBuffer(buf);
  }
  const binary = atob(base64);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 严格识别确定性压缩信封（仅允许 `{ compressed: true, alg, data }` 三个字段）。 */
export function isCompressedRelayEnvelope(value: unknown): value is CompressedRelayEnvelope {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 3) return false;
  return (
    value.compressed === true &&
    (value.alg === 'deflate-raw' || value.alg === 'gzip') &&
    typeof value.data === 'string'
  );
}

function hasNativeCompressionStreams(): boolean {
  return typeof globalThis.CompressionStream === 'function' && typeof globalThis.DecompressionStream === 'function';
}

async function compressWithStreams(
  bytes: Uint8Array<ArrayBuffer>,
  alg: RelayCompressionAlgorithm,
): Promise<Uint8Array<ArrayBuffer>> {
  const cs = new globalThis.CompressionStream(alg);
  const writer = cs.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close());

  const reader = cs.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      total += value.byteLength;
    }
    await writePromise;
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks, total);
}

async function decompressWithStreams(
  bytes: Uint8Array<ArrayBuffer>,
  alg: RelayCompressionAlgorithm,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const ds = new globalThis.DecompressionStream(alg);
  const writer = ds.writable.getWriter();
  const writePromise = writer
    .write(bytes)
    .then(() => writer.close())
    .catch(() => {
      // Write errors caused by early abort/cancel on zip-bomb detection are expected.
    });

  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new RelayDecompressionLimitError(maxBytes, total);
      }
      chunks.push(value);
    }
    await writePromise;
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks, total);
}

interface NodeZlibModule {
  deflateRawSync(buf: Uint8Array): Uint8Array;
  gzipSync(buf: Uint8Array): Uint8Array;
  inflateRawSync(buf: Uint8Array, options: { readonly maxOutputLength: number }): Uint8Array;
  gunzipSync(buf: Uint8Array, options: { readonly maxOutputLength: number }): Uint8Array;
}

async function loadNodeZlib(): Promise<NodeZlibModule | undefined> {
  const proc = (globalThis as { process?: { versions?: { node?: string } } }).process;
  if (!proc?.versions?.node) return undefined;
  const specifier = 'node:zlib';
  try {
    return (await import(/* @vite-ignore */ specifier)) as NodeZlibModule;
  } catch {
    return undefined;
  }
}

export async function compressRelayBytes(
  bytes: Uint8Array,
  alg: RelayCompressionAlgorithm = DEFAULT_RELAY_COMPRESSION_ALGORITHM,
  codec?: RelayByteCodec,
): Promise<Uint8Array<ArrayBuffer>> {
  const input = copyToArrayBuffer(bytes);
  if (codec) {
    return await codec.compress(input, alg);
  }
  if (hasNativeCompressionStreams()) {
    return await compressWithStreams(input, alg);
  }
  const zlib = await loadNodeZlib();
  if (!zlib) {
    throw new Error('No compression implementation available (CompressionStream / node:zlib missing)');
  }
  const out = alg === 'gzip' ? zlib.gzipSync(input) : zlib.deflateRawSync(input);
  return copyToArrayBuffer(out);
}

export async function decompressRelayBytes(
  bytes: Uint8Array,
  alg: RelayCompressionAlgorithm = DEFAULT_RELAY_COMPRESSION_ALGORITHM,
  maxBytes: number = DEFAULT_MAX_DECOMPRESSED_BYTES,
  codec?: RelayByteCodec,
): Promise<Uint8Array<ArrayBuffer>> {
  const input = copyToArrayBuffer(bytes);
  if (codec) {
    const out = await codec.decompress(input, alg, maxBytes);
    if (out.byteLength > maxBytes) {
      throw new RelayDecompressionLimitError(maxBytes, out.byteLength);
    }
    return out;
  }
  if (hasNativeCompressionStreams()) {
    return await decompressWithStreams(input, alg, maxBytes);
  }
  const zlib = await loadNodeZlib();
  if (!zlib) {
    throw new Error('No decompression implementation available (DecompressionStream / node:zlib missing)');
  }
  try {
    const out =
      alg === 'gzip'
        ? zlib.gunzipSync(input, { maxOutputLength: maxBytes })
        : zlib.inflateRawSync(input, { maxOutputLength: maxBytes });
    return copyToArrayBuffer(out);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new RelayDecompressionLimitError(maxBytes, maxBytes + 1);
    }
    throw error;
  }
}

/**
 * 编码中继帧载荷：
 * - 字节数小于 `thresholdBytes`（默认 1024）直接原样透传；
 * - 压缩并序列化为 `{ compressed: true, alg, data }` 后若未严格变小，也直接原样透传。
 */
export async function encodeRelayFramePayload(
  raw: string,
  options: RelayCompressionOptions = {},
): Promise<string> {
  const thresholdBytes = options.thresholdBytes ?? DEFAULT_COMPRESSION_THRESHOLD_BYTES;
  const alg = options.algorithm ?? DEFAULT_RELAY_COMPRESSION_ALGORITHM;
  const rawBytes = textEncoder.encode(raw);
  if (rawBytes.byteLength < thresholdBytes) {
    return raw;
  }

  let compressed: Uint8Array<ArrayBuffer>;
  try {
    compressed = await compressRelayBytes(rawBytes, alg, options.codec);
  } catch {
    return raw;
  }

  const envelope: CompressedRelayEnvelope = {
    compressed: true,
    alg,
    data: encodeBase64(compressed),
  };
  const serialized = JSON.stringify(envelope);
  if (textEncoder.encode(serialized).byteLength >= rawBytes.byteLength) {
    return raw;
  }
  return serialized;
}

/**
 * 解码中继帧载荷：
 * - 非压缩信封（含任意旧版 JSON 或文本帧）原样返回；
 * - 压缩信封按流式上限解压，超过 `maxDecompressedBytes`（默认 8 MiB）抛出 `RelayDecompressionLimitError`。
 */
export async function decodeRelayFramePayload(
  wire: string,
  options: RelayDecompressionOptions = {},
): Promise<string> {
  if (!wire.startsWith('{') || !wire.endsWith('}') || !wire.includes('"compressed":true')) {
    return wire;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(wire);
  } catch {
    return wire;
  }

  if (!isCompressedRelayEnvelope(parsed)) {
    return wire;
  }

  const maxBytes = options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  const compressedBytes = decodeBase64Strict(parsed.data);
  const plainBytes = await decompressRelayBytes(compressedBytes, parsed.alg, maxBytes, options.codec);
  return textDecoder.decode(plainBytes);
}
