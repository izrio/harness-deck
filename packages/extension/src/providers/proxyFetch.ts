/**
 * 支持 HTTP/HTTPS/SOCKS5 代理隧道与 WSL2 网络容错的轻量级上游请求封装（零第三方依赖）：
 *
 * - VS Code 本地 Electron 宿主内由 Electron/VS Code 接管 `fetch` 代理与系统证书，保持默认 `fetch`；
 * - VS Code Remote-WSL、JetBrains Sidecar 等纯 Node.js 运行时下，Node 原生 `fetch` 默认忽略
 *   `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 及 IDE 代理配置，此处在命中非回环且未在 `NO_PROXY`
 *   列表的目标地址时自动走 HTTP CONNECT 或 SOCKS5 隧道（独立 `agent: false`、自动 `gzip/deflate/br`
 *   解压与 30x 重定向跟随）；
 * - 针对 WSL2（NAT 与 Mirrored）常见网络故障：
 *   1. 当 WSL2 内未显式配置 `http.proxy` 或代理环境变量时，自动只读探测 Windows 宿主机系统代理
 *      （`HKCU\...\Internet Settings` 的 `ProxyEnable` / `ProxyServer` / `ProxyOverride`，带短缓存与超时保护）；
 *   2. 若配置的代理为回环地址（如从 Windows 同步或探测到的 `127.0.0.1:7890`）且连接失败，自动尝试 WSL2 Windows 宿主机网关 IP；
 *   3. 代理握手具备独立建连超时（不影响长连接/流式响应），避免 WSL2 防火墙丢包时无限挂起；
 *   4. 若代理不可达（如宿主机代理已关闭、未开局域网允许或被防火墙拦截），自动回退直连；
 *   5. 若原生 `fetch`（undici）在 WSL2 下触发 IPv6 黑洞 / `fetch failed`，自动回退纯 IPv4（`family: 4`）直连。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable, type Duplex } from 'node:stream';
import tls from 'node:tls';
import zlib from 'node:zlib';
import WebSocket from 'ws';
import { resolveWslWindowsSpawnSpec } from '../runtime/wsl.ts';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

const MAX_REDIRECTS = 5;
const FALLBACK_TIMEOUT_MS = 10_000;
const PROXY_CONNECT_TIMEOUT_MS = 4_000;
const WSL_WINDOWS_PROXY_CACHE_TTL_MS = 15_000;
const WSL_WINDOWS_PROXY_PROBE_TIMEOUT_MS = 1_500;

let cachedIsWsl: boolean | undefined;

export function isWslEnvironment(): boolean {
  if (cachedIsWsl !== undefined) return cachedIsWsl;
  if (process.platform !== 'linux') {
    cachedIsWsl = false;
    return false;
  }
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP || process.env.WSLENV) {
    cachedIsWsl = true;
    return true;
  }
  try {
    const version = readFileSync('/proc/version', 'utf8');
    cachedIsWsl = /microsoft|wsl/iu.test(version);
  } catch {
    cachedIsWsl = false;
  }
  return cachedIsWsl;
}

/** 解析 `/proc/net/route` 中的小端十六进制 IPv4（如 `01A01BAC` -> `172.27.160.1`）。 */
export function parseProcNetRouteGateway(content: string): string | undefined {
  const lines = content.split(/\r?\n/u);
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i]?.trim().split(/\s+/u);
    if (!cols || cols.length < 3) continue;
    const destination = cols[1];
    const gateway = cols[2];
    if (destination !== '00000000' || !gateway || gateway === '00000000') continue;
    if (!/^[0-9a-fA-F]{8}$/u.test(gateway)) continue;
    const b0 = parseInt(gateway.slice(6, 8), 16);
    const b1 = parseInt(gateway.slice(4, 6), 16);
    const b2 = parseInt(gateway.slice(2, 4), 16);
    const b3 = parseInt(gateway.slice(0, 2), 16);
    if ([b0, b1, b2, b3].some((n) => Number.isNaN(n))) continue;
    return `${b0}.${b1}.${b2}.${b3}`;
  }
  return undefined;
}

/** 在 WSL2 NAT 下快速探测 Windows 宿主机网关 IP（零子进程调用，不会因 WSL interop 挂起）。 */
export function detectWslHostIp(): string | undefined {
  if (!isWslEnvironment()) return undefined;
  try {
    const route = readFileSync('/proc/net/route', 'utf8');
    const gw = parseProcNetRouteGateway(route);
    if (gw && !gw.startsWith('127.')) return gw;
  } catch {
    // ignore
  }
  try {
    const resolv = readFileSync('/etc/resolv.conf', 'utf8');
    const match = /^\s*nameserver\s+(\d+\.\d+\.\d+\.\d+)/mu.exec(resolv);
    const ip = match?.[1];
    if (ip && !ip.startsWith('127.') && ip !== '10.255.255.254') return ip;
  } catch {
    // ignore
  }
  return undefined;
}

/** 展开 Node `fetch failed` 的嵌套 `cause` / `AggregateError`，输出可读错误详情。 */
export function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts: string[] = [];
  const seen = new Set<string>();
  const push = (text: string | undefined) => {
    const clean = text?.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    parts.push(clean);
  };

  push(error.message);
  let cursor: unknown = (error as { cause?: unknown }).cause;
  let depth = 0;
  while (cursor && depth < 4) {
    depth++;
    if (cursor instanceof Error) {
      const code = (cursor as { code?: unknown }).code;
      const codeStr = typeof code === 'string' && code ? code : undefined;
      const subErrors = (cursor as { errors?: unknown[] }).errors;
      if (Array.isArray(subErrors) && subErrors.length > 0) {
        const subParts = subErrors
          .slice(0, 3)
          .map((item) => {
            if (item instanceof Error) {
              const subCode = (item as { code?: unknown }).code;
              return typeof subCode === 'string' && subCode
                ? item.message
                  ? `${subCode}: ${item.message}`
                  : subCode
                : item.message || item.name;
            }
            return String(item);
          })
          .filter(Boolean);
        if (subParts.length > 0) push(subParts.join(', '));
      } else if (codeStr && cursor.message && !cursor.message.includes(codeStr)) {
        push(`${codeStr}: ${cursor.message}`);
      } else {
        push(cursor.message || codeStr);
      }
      cursor = (cursor as { cause?: unknown }).cause;
    } else {
      push(String(cursor));
      break;
    }
  }

  if (parts.length <= 1) return parts[0] ?? error.name;
  return `${parts[0]} (${parts.slice(1).join(' -> ')})`;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower.endsWith('.localhost');
}

export function shouldBypassHttpProxy(targetUrl: URL, noProxyRaw?: string): boolean {
  const host = targetUrl.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (isLoopbackHost(host)) return true;
  const raw = noProxyRaw ?? process.env.NO_PROXY ?? process.env.no_proxy ?? '';
  if (!raw.trim()) return false;
  for (const token of raw.split(',')) {
    const entry = token.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    const cleanHost = entry.replace(/:\d+$/u, '').replace(/^\./u, '');
    if (!cleanHost) continue;
    if (host === cleanHost || host.endsWith(`.${cleanHost}`)) return true;
  }
  return false;
}

export function isSocksProxyProtocol(protocol: string): boolean {
  const lower = protocol.toLowerCase();
  return lower === 'socks:' || lower === 'socks5:' || lower === 'socks5h:';
}

export function parseProxyUrl(raw: string, defaultProtocol: 'http:' | 'socks5:' = 'http:'): URL | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `${defaultProtocol}//${trimmed}`);
    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      !isSocksProxyProtocol(parsed.protocol)
    ) {
      return undefined;
    }
    if (!parsed.hostname) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function resolveHttpProxyUrl(targetUrl: URL, configuredProxy?: string): URL | undefined {
  if (shouldBypassHttpProxy(targetUrl)) return undefined;
  const isHttps = targetUrl.protocol === 'https:';
  const raw =
    configuredProxy?.trim() ||
    (isHttps
      ? (process.env.HTTPS_PROXY ??
        process.env.https_proxy ??
        process.env.HTTP_PROXY ??
        process.env.http_proxy ??
        process.env.ALL_PROXY ??
        process.env.all_proxy)
      : (process.env.HTTP_PROXY ??
        process.env.http_proxy ??
        process.env.ALL_PROXY ??
        process.env.all_proxy)) ||
    '';
  if (!raw.trim()) return undefined;
  return parseProxyUrl(raw, 'http:');
}

export interface WindowsSystemProxyConfig {
  readonly enabled: boolean;
  readonly defaultProxy?: string;
  readonly httpProxy?: string;
  readonly httpsProxy?: string;
  readonly socksProxy?: string;
  readonly proxyOverride?: string;
}

/** 判断目标主机是否命中 Windows `ProxyOverride`（分号分隔，支持 `<local>` 与通配符 `*`）。 */
export function matchesWindowsProxyOverride(hostname: string, overrideRaw?: string): boolean {
  if (!overrideRaw?.trim()) return false;
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  for (const token of overrideRaw.split(/[;,]/u)) {
    const entry = token.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '<local>') {
      if (!host.includes('.')) return true;
      continue;
    }
    const clean = entry
      .replace(/^[a-z][a-z0-9+.-]*:\/\//iu, '')
      .replace(/:\d+$/u, '')
      .replace(/\/.*$/u, '');
    if (!clean) continue;
    if (!clean.includes('*')) {
      if (host === clean || host.endsWith(`.${clean}`)) return true;
      continue;
    }
    const escaped = clean.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*');
    if (new RegExp(`^${escaped}$`, 'iu').test(host)) return true;
  }
  return false;
}

function normalizeWindowsProxyValue(raw: string, defaultProtocol: 'http:' | 'socks5:'): string | undefined {
  const parsed = parseProxyUrl(raw, defaultProtocol);
  return parsed?.toString();
}

/** 解析 `reg.exe query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"` 输出。 */
export function parseWindowsInternetSettingsProxy(regOutput: string): WindowsSystemProxyConfig {
  const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/mu.exec(regOutput);
  const enableRaw = enableMatch?.[1];
  const enabled = enableRaw ? Number.parseInt(enableRaw, enableRaw.startsWith('0x') || enableRaw.startsWith('0X') ? 16 : 10) !== 0 : false;
  if (!enabled) {
    return { enabled: false };
  }

  const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+?)\s*$/mu.exec(regOutput);
  const overrideMatch = /^\s*ProxyOverride\s+REG_SZ\s+(.+?)\s*$/mu.exec(regOutput);
  const serverRaw = serverMatch?.[1]?.trim() ?? '';
  const proxyOverride = overrideMatch?.[1]?.trim() || undefined;
  if (!serverRaw) {
    return { enabled: false };
  }

  let defaultProxy: string | undefined;
  let httpProxy: string | undefined;
  let httpsProxy: string | undefined;
  let socksProxy: string | undefined;

  if (serverRaw.includes('=')) {
    for (const part of serverRaw.split(';')) {
      const eqIdx = part.indexOf('=');
      if (eqIdx <= 0) continue;
      const scheme = part.slice(0, eqIdx).trim().toLowerCase();
      const val = part.slice(eqIdx + 1).trim();
      if (!val) continue;
      if (scheme === 'http') {
        httpProxy = normalizeWindowsProxyValue(val, 'http:');
      } else if (scheme === 'https') {
        // Windows `https=127.0.0.1:7890` 指经由 HTTP CONNECT 代理转发 HTTPS 流量，而非向代理发 TLS
        httpsProxy = normalizeWindowsProxyValue(val, 'http:');
      } else if (scheme === 'socks' || scheme === 'socks5' || scheme === 'socks5h') {
        socksProxy = normalizeWindowsProxyValue(val, 'socks5:');
      }
    }
  } else {
    defaultProxy = normalizeWindowsProxyValue(serverRaw, 'http:');
  }

  const hasAny = Boolean(defaultProxy || httpProxy || httpsProxy || socksProxy);
  if (!hasAny) {
    return { enabled: false };
  }

  return {
    enabled: true,
    ...(defaultProxy ? { defaultProxy } : {}),
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(socksProxy ? { socksProxy } : {}),
    ...(proxyOverride ? { proxyOverride } : {}),
  };
}

/** 按目标 URL 从 Windows 系统代理配置中选出适用代理地址（遵守 loopback、`NO_PROXY` 与 `ProxyOverride`）。 */
export function selectWindowsSystemProxyUrl(config: WindowsSystemProxyConfig | undefined, targetUrl: URL): URL | undefined {
  if (!config?.enabled) return undefined;
  if (shouldBypassHttpProxy(targetUrl)) return undefined;
  if (matchesWindowsProxyOverride(targetUrl.hostname, config.proxyOverride)) return undefined;
  const raw =
    targetUrl.protocol === 'https:'
      ? (config.httpsProxy ?? config.httpProxy ?? config.defaultProxy ?? config.socksProxy)
      : (config.httpProxy ?? config.defaultProxy ?? config.socksProxy);
  return raw ? parseProxyUrl(raw, 'http:') : undefined;
}

function resolveWindowsRegExe(): string | undefined {
  const candidates = [
    '/mnt/c/Windows/System32/reg.exe',
    '/mnt/c/WINDOWS/system32/reg.exe',
    '/mnt/c/WINDOWS/System32/reg.exe',
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return process.env.WSL_INTEROP ? 'reg.exe' : undefined;
}

let cachedWslWindowsProxy: { readonly expiresAt: number; readonly config: WindowsSystemProxyConfig | undefined } | undefined;
let inflightWslWindowsProxyProbe: Promise<WindowsSystemProxyConfig | undefined> | undefined;

export function resetWslWindowsProxyCache(): void {
  cachedWslWindowsProxy = undefined;
  inflightWslWindowsProxyProbe = undefined;
}

function queryWindowsInternetSettingsRegistry(): Promise<WindowsSystemProxyConfig | undefined> {
  if (process.platform !== 'linux' || !isWslEnvironment()) return Promise.resolve(undefined);
  const regExe = resolveWindowsRegExe();
  if (!regExe) return Promise.resolve(undefined);

  return new Promise((resolveOut) => {
    let settled = false;
    const chunks: Buffer[] = [];
    const finish = (config: WindowsSystemProxyConfig | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOut(config);
    };

    let child;
    try {
      const spec = resolveWslWindowsSpawnSpec(regExe, [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      ]);
      child = spawn(spec.file, [...spec.args], {
        ...(spec.env ? { env: spec.env } : {}),
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      finish(undefined);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(undefined);
    }, WSL_WINDOWS_PROXY_PROBE_TIMEOUT_MS);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.once('error', () => finish(undefined));
    child.once('close', (code) => {
      if (code !== 0 && chunks.length === 0) {
        finish(undefined);
        return;
      }
      const output = Buffer.concat(chunks).toString('utf8');
      finish(parseWindowsInternetSettingsProxy(output));
    });
  });
}

/** 在 WSL2 环境下带短缓存异步探测 Windows 宿主机系统代理；非 WSL2 或未开启代理时返回 undefined。 */
export async function detectWslWindowsProxy(targetUrl: URL): Promise<URL | undefined> {
  if (process.platform !== 'linux' || !isWslEnvironment()) return undefined;
  if (shouldBypassHttpProxy(targetUrl)) return undefined;

  const now = Date.now();
  if (cachedWslWindowsProxy && cachedWslWindowsProxy.expiresAt > now) {
    return selectWindowsSystemProxyUrl(cachedWslWindowsProxy.config, targetUrl);
  }

  if (!inflightWslWindowsProxyProbe) {
    inflightWslWindowsProxyProbe = queryWindowsInternetSettingsRegistry()
      .then((config) => {
        cachedWslWindowsProxy = {
          expiresAt: Date.now() + WSL_WINDOWS_PROXY_CACHE_TTL_MS,
          config,
        };
        return config;
      })
      .finally(() => {
        inflightWslWindowsProxyProbe = undefined;
      });
  }

  const config = await inflightWslWindowsProxyProbe;
  return selectWindowsSystemProxyUrl(config, targetUrl);
}

function normalizeHeaders(headersInit: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headersInit) return out;
  if (headersInit instanceof Headers) {
    headersInit.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headersInit)) {
    for (const [k, v] of headersInit) out[k] = v;
    return out;
  }
  for (const [k, v] of Object.entries(headersInit)) {
    if (v !== undefined) out[k] = String(v);
  }
  return out;
}

function bodyToBuffer(body: RequestInit['body']): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  return undefined;
}

function proxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
  return `Basic ${Buffer.from(creds, 'utf8').toString('base64')}`;
}

function incomingToWebResponse(incoming: http.IncomingMessage): Response {
  const headers = new Headers();
  for (const [key, val] of Object.entries(incoming.headers)) {
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      for (const item of val) headers.append(key, item);
    } else {
      headers.set(key, val);
    }
  }
  const status = incoming.statusCode ?? 502;
  const noBodyStatus = status === 204 || status === 205 || status === 304;
  if (noBodyStatus) {
    incoming.resume();
    return new Response(null, {
      status,
      statusText: incoming.statusMessage ?? '',
      headers,
    });
  }

  let bodyStream: Readable = incoming;
  const rawEncoding = headers.get('content-encoding')?.trim().toLowerCase();
  if (rawEncoding === 'gzip' || rawEncoding === 'x-gzip') {
    const gunzip = zlib.createGunzip();
    incoming.on('error', (err) => gunzip.destroy(err));
    bodyStream = incoming.pipe(gunzip);
    headers.delete('content-encoding');
    headers.delete('content-length');
  } else if (rawEncoding === 'deflate') {
    const inflate = zlib.createInflate();
    incoming.on('error', (err) => inflate.destroy(err));
    bodyStream = incoming.pipe(inflate);
    headers.delete('content-encoding');
    headers.delete('content-length');
  } else if (rawEncoding === 'br') {
    const brotli = zlib.createBrotliDecompress();
    incoming.on('error', (err) => brotli.destroy(err));
    bodyStream = incoming.pipe(brotli);
    headers.delete('content-encoding');
    headers.delete('content-length');
  }

  const webBody = Readable.toWeb(bodyStream) as unknown as ReadableStream<Uint8Array>;
  return new Response(webBody, {
    status,
    statusText: incoming.statusMessage ?? '',
    headers,
  });
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function buildRedirectInit(
  currentUrl: URL,
  nextUrl: URL,
  status: number,
  init?: RequestInit,
): RequestInit {
  const prevMethod = (init?.method ?? 'GET').toUpperCase();
  const switchToGet = status === 303 || ((status === 301 || status === 302) && prevMethod === 'POST');
  const headers = normalizeHeaders(init?.headers);
  if (nextUrl.origin !== currentUrl.origin) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'authorization' || key.toLowerCase() === 'cookie') {
        delete headers[key];
      }
    }
  }
  if (switchToGet) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-length' || key.toLowerCase() === 'content-type') {
        delete headers[key];
      }
    }
  }
  return {
    ...init,
    method: switchToGet ? 'GET' : prevMethod,
    headers,
    ...(switchToGet ? { body: null } : {}),
  };
}

class SingleHttpSocketAgent extends http.Agent {
  constructor(private readonly socket: net.Socket) {
    super({ keepAlive: false });
  }

  override createConnection(): net.Socket {
    return this.socket;
  }
}

class SingleHttpsSocketAgent extends https.Agent {
  constructor(private readonly socket: net.Socket) {
    super({ keepAlive: false });
  }

  override createConnection(): net.Socket {
    return this.socket;
  }
}

function createSingleSocketAgent(socket: net.Socket, isHttps: boolean): http.Agent {
  return isHttps ? new SingleHttpsSocketAgent(socket) : new SingleHttpSocketAgent(socket);
}

interface SocketHandoffState {
  error?: Error;
  readonly listener: (err: Error) => void;
}

const socketHandoffGuards = new WeakMap<net.Socket, SocketHandoffState>();

/**
 * 隧道握手 Promise resolve 后到调用方挂载监听之间存在微任务窗口；
 * 挂载临时 error 监听器兜底，避免期间对端 TCP RST 触发未捕获的 `error` 事件导致进程崩溃。
 */
function guardSocketHandoff<T extends net.Socket>(socket: T): T {
  if (socketHandoffGuards.has(socket)) return socket;
  const state: SocketHandoffState = {
    listener: (err: Error) => {
      state.error = err;
    },
  };
  socketHandoffGuards.set(socket, state);
  socket.on('error', state.listener);
  return socket;
}

function claimHandoffSocket(socket: net.Socket): void {
  const state = socketHandoffGuards.get(socket);
  if (state) {
    socketHandoffGuards.delete(socket);
    socket.removeListener('error', state.listener);
    if (state.error) {
      socket.destroy();
      throw state.error;
    }
  }
  if (socket.destroyed) {
    throw new Error('Proxy tunnel socket closed before request handoff');
  }
}

function requestViaTunnelSocket(
  targetUrl: URL,
  tunnelSocket: net.Socket,
  init?: RequestInit,
): Promise<Response> {
  const signal = init?.signal ?? undefined;
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = normalizeHeaders(init?.headers);
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'accept-encoding')) {
    headers['accept-encoding'] = 'gzip, deflate, br';
  }
  const bodyBuf = bodyToBuffer(init?.body);
  if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
    headers['content-length'] = String(bodyBuf.byteLength);
  }
  const isHttps = targetUrl.protocol === 'https:';
  const targetHost = targetUrl.hostname.replace(/^\[|\]$/gu, '');
  const targetPort = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;

  return new Promise<Response>((resolve, reject) => {
    try {
      claimHandoffSocket(tunnelSocket);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (signal?.aborted) {
      tunnelSocket.destroy();
      reject(signal.reason ?? new Error('The operation was aborted'));
      return;
    }
    let settled = false;
    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      tunnelSocket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    // 必须传自定义 http/https.Agent：Node 22 下 `agent: false` 会忽略 `createConnection` 并重新直连目标主机；
    // 同时可防止 VS Code `@vscode/proxy-agent` 劫持未指定 `agent` 的请求。
    const req = (isHttps ? https : http).request(
      {
        host: targetHost,
        port: targetPort,
        agent: createSingleSocketAgent(tunnelSocket, isHttps),
        method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: {
          host: targetUrl.host,
          ...headers,
        },
      },
      (res) => {
        if (settled) {
          res.resume();
          return;
        }
        settled = true;
        cleanup();
        resolve(incomingToWebResponse(res));
      },
    );
    const onAbort = () => {
      const err = signal?.reason instanceof Error ? signal.reason : new Error('The operation was aborted');
      req.destroy(err);
      finishError(err);
    };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
    req.once('error', finishError);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function requestViaHttpProxyOnce(
  targetUrl: URL,
  proxyUrl: URL,
  init?: RequestInit,
  proxyTimeoutMs = PROXY_CONNECT_TIMEOUT_MS,
): Promise<Response> {
  const signal = init?.signal ?? undefined;
  if (signal?.aborted) {
    throw signal.reason ?? new Error('The operation was aborted');
  }

  if (targetUrl.protocol === 'http:') {
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = normalizeHeaders(init?.headers);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'accept-encoding')) {
      headers['accept-encoding'] = 'gzip, deflate, br';
    }
    const bodyBuf = bodyToBuffer(init?.body);
    if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(bodyBuf.byteLength);
    }
    const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/gu, '');
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === 'https:' ? 443 : 80;
    const proxyAuth = proxyAuthHeader(proxyUrl);

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      const reqHeaders: Record<string, string> = {
        host: targetUrl.host,
        ...headers,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      };
      const req = (proxyUrl.protocol === 'https:' ? https : http).request(
        {
          host: proxyHost,
          port: proxyPort,
          agent: false,
          method,
          path: targetUrl.toString(),
          headers: reqHeaders,
        },
        (res) => {
          if (settled) {
            res.resume();
            return;
          }
          settled = true;
          cleanup();
          resolve(incomingToWebResponse(res));
        },
      );
      const connectTimer = setTimeout(() => {
        const err = new Error(`HTTP proxy connect timed out (${proxyHost}:${proxyPort})`);
        req.destroy(err);
        finishError(err);
      }, proxyTimeoutMs);
      connectTimer.unref?.();
      const finishError = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const onAbort = () => {
        const err = signal?.reason instanceof Error ? signal.reason : new Error('The operation was aborted');
        req.destroy(err);
        finishError(err);
      };
      const cleanup = () => {
        clearTimeout(connectTimer);
        signal?.removeEventListener('abort', onAbort);
      };
      const readyEvent = proxyUrl.protocol === 'https:' ? 'secureConnect' : 'connect';
      req.once('socket', (sock) => {
        if (!sock.connecting && proxyUrl.protocol !== 'https:') {
          clearTimeout(connectTimer);
        } else {
          sock.once(readyEvent, () => clearTimeout(connectTimer));
        }
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      req.once('error', finishError);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  // HTTPS 目标通过原始套接字 HTTP CONNECT 隧道建立 TLS 连接，避开 Node 22 连接池与 `@vscode/proxy-agent` 劫持
  const targetHost = targetUrl.hostname.replace(/^\[|\]$/gu, '');
  const targetPort = targetUrl.port ? Number(targetUrl.port) : 443;
  const tlsSocket = await connectViaHttpProxyTunnel(
    proxyUrl,
    targetHost,
    targetPort,
    true,
    proxyTimeoutMs,
    undefined,
    signal,
  );
  return requestViaTunnelSocket(targetUrl, tlsSocket, init);
}

async function requestViaSocks5ProxyOnce(
  targetUrl: URL,
  proxyUrl: URL,
  init?: RequestInit,
  proxyTimeoutMs = PROXY_CONNECT_TIMEOUT_MS,
): Promise<Response> {
  const signal = init?.signal ?? undefined;
  if (signal?.aborted) {
    throw signal.reason ?? new Error('The operation was aborted');
  }
  const isHttps = targetUrl.protocol === 'https:';
  const targetHost = targetUrl.hostname.replace(/^\[|\]$/gu, '');
  const targetPort = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;

  const tunnelSocket = await connectViaSocks5Tunnel(
    proxyUrl,
    targetHost,
    targetPort,
    isHttps,
    proxyTimeoutMs,
    undefined,
    signal,
  );
  return requestViaTunnelSocket(targetUrl, tunnelSocket, init);
}

async function fetchViaProxy(
  targetUrl: URL,
  proxyUrl: URL,
  init?: RequestInit,
  proxyTimeoutMs = PROXY_CONNECT_TIMEOUT_MS,
  redirectDepth = 0,
): Promise<Response> {
  const res = isSocksProxyProtocol(proxyUrl.protocol)
    ? await requestViaSocks5ProxyOnce(targetUrl, proxyUrl, init, proxyTimeoutMs)
    : await requestViaHttpProxyOnce(targetUrl, proxyUrl, init, proxyTimeoutMs);
  if (init?.redirect !== 'manual' && isRedirectStatus(res.status) && redirectDepth < MAX_REDIRECTS) {
    const location = res.headers.get('location');
    if (location) {
      await res.body?.cancel().catch(() => undefined);
      const nextUrl = new URL(location, targetUrl);
      const nextInit = buildRedirectInit(targetUrl, nextUrl, res.status, init);
      return fetchViaProxy(nextUrl, proxyUrl, nextInit, proxyTimeoutMs, redirectDepth + 1);
    }
  }
  return res;
}

function requestDirectNodeOnce(
  targetUrl: URL,
  init?: RequestInit,
  family?: 4 | 6,
): Promise<Response> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = normalizeHeaders(init?.headers);
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'accept-encoding')) {
    headers['accept-encoding'] = 'gzip, deflate, br';
  }
  const bodyBuf = bodyToBuffer(init?.body);
  if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
    headers['content-length'] = String(bodyBuf.byteLength);
  }
  const signal = init?.signal ?? undefined;
  const isHttps = targetUrl.protocol === 'https:';
  const port = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;

  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('The operation was aborted'));
      return;
    }
    let settled = false;
    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const req = (isHttps ? https : http).request(
      {
        host: targetUrl.hostname.replace(/^\[|\]$/gu, ''),
        port,
        agent: false,
        ...(family ? { family } : {}),
        method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: {
          host: targetUrl.host,
          ...headers,
        },
      },
      (res) => {
        if (settled) {
          res.resume();
          return;
        }
        settled = true;
        cleanup();
        resolve(incomingToWebResponse(res));
      },
    );
    const onAbort = () => {
      const err = signal?.reason instanceof Error ? signal.reason : new Error('The operation was aborted');
      req.destroy(err);
      finishError(err);
    };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
    req.once('error', finishError);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function fetchDirectNode(
  targetUrl: URL,
  init?: RequestInit,
  family?: 4 | 6,
  redirectDepth = 0,
): Promise<Response> {
  const res = await requestDirectNodeOnce(targetUrl, init, family);
  if (init?.redirect !== 'manual' && isRedirectStatus(res.status) && redirectDepth < MAX_REDIRECTS) {
    const location = res.headers.get('location');
    if (location) {
      await res.body?.cancel().catch(() => undefined);
      const nextUrl = new URL(location, targetUrl);
      const nextInit = buildRedirectInit(targetUrl, nextUrl, res.status, init);
      return fetchDirectNode(nextUrl, nextInit, family, redirectDepth + 1);
    }
  }
  return res;
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || /timeout|timed out/iu.test(err.message));
}

function isCallerManualAbort(signal: AbortSignal | null | undefined, err: unknown): boolean {
  if (!signal?.aborted) return false;
  if (isTimeoutError(signal.reason) || isTimeoutError(err)) return false;
  return true;
}

function withFreshFallbackSignal(init?: RequestInit): RequestInit | undefined {
  if (!init?.signal?.aborted) return init;
  if (!isTimeoutError(init.signal.reason)) return init;
  return { ...init, signal: AbortSignal.timeout(FALLBACK_TIMEOUT_MS) };
}

function isProxySocketFailure(err: unknown): boolean {
  const msg = describeFetchError(err);
  return /Failed to establish a socket connection to proxies|ERR_PROXY_CONNECTION_FAILED|HTTP proxy CONNECT failed/iu.test(
    msg,
  );
}

export function createProxyAwareFetch(
  getHttpProxy?: () => string | undefined,
  options?: {
    readonly isElectron?: boolean;
    readonly isWsl?: boolean;
    readonly wslHostIp?: () => string | undefined;
    readonly detectWslProxy?: (targetUrl: URL) => Promise<URL | undefined>;
    readonly proxyConnectTimeoutMs?: number;
    readonly baseFetch?: FetchLike;
    /** 仅测试用：强制跳过环回地址免代理规则，以验证本地 mock proxy 行为。 */
    readonly bypassLoopback?: boolean;
  },
): FetchLike {
  const isElectron = options?.isElectron ?? Boolean((process.versions as Record<string, string | undefined>).electron);
  const inWsl = options?.isWsl ?? isWslEnvironment();
  const resolveWslHost = options?.wslHostIp ?? detectWslHostIp;
  const resolveWslProxy = options?.detectWslProxy ?? detectWslWindowsProxy;
  const proxyTimeoutMs = options?.proxyConnectTimeoutMs ?? PROXY_CONNECT_TIMEOUT_MS;
  const baseFetch: FetchLike = options?.baseFetch ?? ((input, init) => fetch(input, init));

  const resolveExplicitProxy = (targetUrl: URL): URL | undefined => {
    if (options?.bypassLoopback === false) {
      const isHttps = targetUrl.protocol === 'https:';
      const raw =
        getHttpProxy?.()?.trim() ||
        (isHttps
          ? (process.env.HTTPS_PROXY ??
            process.env.https_proxy ??
            process.env.HTTP_PROXY ??
            process.env.http_proxy ??
            process.env.ALL_PROXY ??
            process.env.all_proxy)
          : (process.env.HTTP_PROXY ??
            process.env.http_proxy ??
            process.env.ALL_PROXY ??
            process.env.all_proxy)) ||
        '';
      return raw.trim() ? parseProxyUrl(raw, 'http:') : undefined;
    }
    return resolveHttpProxyUrl(targetUrl, getHttpProxy?.());
  };

  return async (input, init) => {
    const targetUrl = input instanceof URL ? input : new URL(String(input));

    if (!isElectron && (targetUrl.protocol === 'http:' || targetUrl.protocol === 'https:')) {
      const explicitProxy = resolveExplicitProxy(targetUrl);
      let proxyUrl = explicitProxy;
      let resolvedSource: 'explicit' | 'wsl-auto' | undefined = explicitProxy ? 'explicit' : undefined;

      if (!proxyUrl && inWsl && (options?.bypassLoopback === false || !shouldBypassHttpProxy(targetUrl))) {
        try {
          proxyUrl = await resolveWslProxy(targetUrl);
          if (proxyUrl) resolvedSource = 'wsl-auto';
        } catch {
          proxyUrl = undefined;
        }
      }

      if (proxyUrl) {
        const triedProxies: string[] = [proxyUrl.host];
        let lastProxyErr: unknown;
        try {
          return await fetchViaProxy(targetUrl, proxyUrl, init, proxyTimeoutMs);
        } catch (proxyErr) {
          lastProxyErr = proxyErr;
          if (isCallerManualAbort(init?.signal, proxyErr)) throw proxyErr;

          // WSL2 NAT：若代理为回环地址（如 Windows 同步或自动探测到的 127.0.0.1:7890），尝试转发到 Windows 宿主机网关 IP
          if (inWsl && isLoopbackHost(proxyUrl.hostname)) {
            const hostIp = resolveWslHost();
            if (hostIp && hostIp !== proxyUrl.hostname) {
              const wslProxyUrl = new URL(proxyUrl.toString());
              wslProxyUrl.hostname = hostIp;
              triedProxies.push(wslProxyUrl.host);
              try {
                return await fetchViaProxy(targetUrl, wslProxyUrl, withFreshFallbackSignal(init), proxyTimeoutMs);
              } catch (wslProxyErr) {
                lastProxyErr = wslProxyErr;
                if (isCallerManualAbort(init?.signal, wslProxyErr)) throw wslProxyErr;
              }
            }
          }

          // 代理不可达（如 WSL2 autoProxy 过期、Windows 代理未开启局域网允许或防火墙拦截）时回退直连，优先 IPv4 避开 WSL2 IPv6 黑洞
          const fallbackInit = withFreshFallbackSignal(init);
          try {
            return await fetchDirectNode(targetUrl, fallbackInit, 4);
          } catch (directNodeErr) {
            if (isCallerManualAbort(init?.signal, directNodeErr)) throw directNodeErr;
            try {
              return await baseFetch(input, withFreshFallbackSignal(fallbackInit));
            } catch (directBaseErr) {
              if (isCallerManualAbort(init?.signal, directBaseErr)) throw directBaseErr;
              if (resolvedSource === 'wsl-auto') {
                throw new Error(
                  `WSL2 Windows proxy (${triedProxies.join(' -> ')}) failed: ${describeFetchError(lastProxyErr)}; direct connection failed: ${describeFetchError(directBaseErr ?? directNodeErr)}`,
                  { cause: lastProxyErr },
                );
              }
              throw proxyErr;
            }
          }
        }
      }
    }

    try {
      return await baseFetch(input, init);
    } catch (directErr) {
      if (isCallerManualAbort(init?.signal, directErr)) throw directErr;
      // Electron / VS Code 宿主下若系统/配置代理不可达（如 127.0.0.1:7890 未启动导致代理建连失败），回退直连
      if (isElectron && isProxySocketFailure(directErr) && (targetUrl.protocol === 'http:' || targetUrl.protocol === 'https:')) {
        try {
          return await fetchDirectNode(targetUrl, withFreshFallbackSignal(init));
        } catch {
          throw directErr;
        }
      }
      if (isElectron) throw directErr;
      // WSL2 / 纯 Node 运行时下原生 fetch（undici）遇 IPv6 黑洞或 DNS 隧道异常时，回退纯 IPv4 Node 直连
      if (inWsl && (targetUrl.protocol === 'http:' || targetUrl.protocol === 'https:')) {
        try {
          return await fetchDirectNode(targetUrl, withFreshFallbackSignal(init), 4);
        } catch {
          throw directErr;
        }
      }
      throw directErr;
    }
  };
}

const PROXY_WS_CONNECT_TIMEOUT_MS = 3_500;
const DIRECT_WS_CONNECT_TIMEOUT_MS = 10_000;
const MAX_CONNECT_HEADER_BYTES = 16 * 1024;

function upgradeSocketToTls(
  socket: net.Socket,
  targetHost: string,
  timeoutMs: number,
  rejectUnauthorized?: boolean,
  signal?: AbortSignal,
): Promise<tls.TLSSocket> {
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    if (signal?.aborted) {
      socket.destroy();
      reject(signal.reason ?? new Error('The operation was aborted'));
      return;
    }
    let settled = false;
    const tlsSocket = tls.connect({
      socket,
      ...(net.isIP(targetHost) === 0 ? { servername: targetHost } : {}),
      ...(rejectUnauthorized !== undefined ? { rejectUnauthorized } : {}),
    });
    const timer = setTimeout(() => {
      finishError(new Error(`TLS handshake timed out (${targetHost})`));
    }, timeoutMs);
    timer.unref?.();
    const onAbort = () => {
      finishError(signal?.reason instanceof Error ? signal.reason : new Error('The operation was aborted'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      tlsSocket.removeListener('secureConnect', onSecureConnect);
      tlsSocket.removeListener('error', finishError);
      tlsSocket.removeListener('close', onClose);
    };
    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket.destroy();
      socket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onClose = () => finishError(new Error('TLS socket closed during handshake'));
    const onSecureConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket.setTimeout(0);
      resolve(guardSocketHandoff(tlsSocket));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    tlsSocket.once('secureConnect', onSecureConnect);
    tlsSocket.once('error', finishError);
    tlsSocket.once('close', onClose);
  });
}

/**
 * 直接用原始 `net.connect` / `tls.connect` 建立 HTTP CONNECT 隧道（绕过 VS Code `@vscode/proxy-agent`
 * 对全局 `http.request` 的劫持），并在需要时完成目标主机 TLS 握手。
 */
function connectViaHttpProxyTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  isSecure: boolean,
  timeoutMs: number,
  rejectUnauthorized?: boolean,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('The operation was aborted'));
      return;
    }
    const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/gu, '');
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === 'https:' ? 443 : 80;
    const authority = net.isIP(targetHost) === 6 ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
    const proxyAuth = proxyAuthHeader(proxyUrl);

    let settled = false;
    let rawBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    const rawSocket: net.Socket =
      proxyUrl.protocol === 'https:'
        ? tls.connect({
            host: proxyHost,
            port: proxyPort,
            ...(net.isIP(proxyHost) === 0 ? { servername: proxyHost } : {}),
          })
        : net.connect({ host: proxyHost, port: proxyPort });

    const timer = setTimeout(() => {
      finishError(new Error(`Proxy CONNECT timed out (${proxyHost}:${proxyPort})`));
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      finishError(signal?.reason instanceof Error ? signal.reason : new Error('The operation was aborted'));
    };

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      rawSocket.removeListener('connect', onConnected);
      rawSocket.removeListener('secureConnect', onConnected);
      rawSocket.removeListener('data', onData);
      rawSocket.removeListener('error', finishError);
      rawSocket.removeListener('close', onClose);
    };

    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      rawSocket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const onClose = () => {
      finishError(new Error(`Proxy closed connection during CONNECT (${proxyHost}:${proxyPort})`));
    };

    const onConnected = () => {
      const lines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        ...(proxyAuth ? [`Proxy-Authorization: ${proxyAuth}`] : []),
        'Proxy-Connection: Keep-Alive',
        '',
        '',
      ];
      rawSocket.write(lines.join('\r\n'));
    };

    const onData = (chunk: Buffer) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      const headerEnd = rawBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (rawBuf.length > MAX_CONNECT_HEADER_BYTES) {
          finishError(new Error('HTTP proxy CONNECT response header too large'));
        }
        return;
      }
      const headerText = rawBuf.subarray(0, headerEnd).toString('latin1');
      const leftover = rawBuf.subarray(headerEnd + 4);
      const statusLine = headerText.split('\r\n', 1)[0] ?? '';
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})/u.exec(statusLine);
      const status = match ? Number(match[1]) : 0;
      if (status < 200 || status >= 300) {
        finishError(new Error(`HTTP proxy CONNECT failed with status ${status || 'invalid'}`));
        return;
      }

      settled = true;
      cleanup();
      if (leftover.length > 0) {
        rawSocket.pause();
        rawSocket.unshift(leftover);
      }

      if (!isSecure) {
        rawSocket.setTimeout(0);
        resolve(guardSocketHandoff(rawSocket));
        return;
      }

      void upgradeSocketToTls(rawSocket, targetHost, timeoutMs, rejectUnauthorized, signal).then(resolve, reject);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    rawSocket.once(proxyUrl.protocol === 'https:' ? 'secureConnect' : 'connect', onConnected);
    rawSocket.on('data', onData);
    rawSocket.once('error', finishError);
    rawSocket.once('close', onClose);
  });
}

function ipv6ToBytes(ip: string): Buffer | undefined {
  const clean = ip.replace(/^\[|\]$/gu, '').split('%')[0] ?? '';
  const halves = clean.split('::');
  if (halves.length > 2) return undefined;
  const parsePart = (part: string): number[] | undefined => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes('.') && i === tokens.length - 1) {
        const octets = tok.split('.').map((n) => Number(n));
        if (octets.length !== 4 || octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return undefined;
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/u.test(tok)) return undefined;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };
  const left = parsePart(halves[0] ?? '');
  const right = halves.length === 2 ? parsePart(halves[1] ?? '') : [];
  if (!left || !right) return undefined;
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return undefined;
  if (missing < 0) return undefined;
  const groups = [...left, ...Array<number>(missing).fill(0), ...right];
  if (groups.length !== 8) return undefined;
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    buf.writeUInt16BE(groups[i]!, i * 2);
  }
  return buf;
}

/**
 * 零第三方依赖 SOCKS5（RFC 1928 / RFC 1929）隧道建连，默认由代理侧解析域名（等同 `socks5h`），
 * 并在需要时完成目标主机 TLS 握手。
 */
function connectViaSocks5Tunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  isSecure: boolean,
  timeoutMs: number,
  rejectUnauthorized?: boolean,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('The operation was aborted'));
      return;
    }

    const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/gu, '');
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : 1080;
    const hasAuth = Boolean(proxyUrl.username || proxyUrl.password);
    const usernameBuf = hasAuth ? Buffer.from(decodeURIComponent(proxyUrl.username), 'utf8') : undefined;
    const passwordBuf = hasAuth ? Buffer.from(decodeURIComponent(proxyUrl.password), 'utf8') : undefined;
    if ((usernameBuf && usernameBuf.length > 255) || (passwordBuf && passwordBuf.length > 255)) {
      reject(new Error('SOCKS5 credentials exceed 255 bytes'));
      return;
    }

    let settled = false;
    let step: 'greeting' | 'auth' | 'connect' = 'greeting';
    let rawBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    const rawSocket = net.connect({ host: proxyHost, port: proxyPort });
    const timer = setTimeout(() => {
      finishError(new Error(`SOCKS5 proxy connect timed out (${proxyHost}:${proxyPort})`));
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      finishError(signal?.reason instanceof Error ? signal.reason : new Error('The operation was aborted'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      rawSocket.removeListener('connect', onConnected);
      rawSocket.removeListener('data', onData);
      rawSocket.removeListener('error', finishError);
      rawSocket.removeListener('close', onClose);
    };
    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      rawSocket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onClose = () => {
      finishError(new Error(`SOCKS5 proxy closed connection during handshake (${proxyHost}:${proxyPort})`));
    };

    const sendConnectRequest = () => {
      const ipVer = net.isIP(targetHost);
      let addrPart: Buffer;
      if (ipVer === 4) {
        const octets = targetHost.split('.').map((n) => Number(n));
        addrPart = Buffer.from([0x01, octets[0]!, octets[1]!, octets[2]!, octets[3]!]);
      } else if (ipVer === 6) {
        const ip6 = ipv6ToBytes(targetHost);
        if (ip6) {
          addrPart = Buffer.concat([Buffer.from([0x04]), ip6]);
        } else {
          const hostBuf = Buffer.from(targetHost, 'utf8');
          addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
        }
      } else {
        const hostBuf = Buffer.from(targetHost, 'utf8');
        if (hostBuf.length > 255) {
          finishError(new Error('Target hostname exceeds 255 bytes for SOCKS5'));
          return;
        }
        addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
      }
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(targetPort, 0);
      rawSocket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));
    };

    const onConnected = () => {
      rawSocket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    };

    const onData = (chunk: Buffer) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      while (!settled) {
        if (step === 'greeting') {
          if (rawBuf.length < 2) return;
          const ver = rawBuf[0]!;
          const method = rawBuf[1]!;
          rawBuf = rawBuf.subarray(2);
          if (ver !== 0x05) {
            finishError(new Error(`Invalid SOCKS5 greeting version: ${ver}`));
            return;
          }
          if (method === 0x02 && usernameBuf && passwordBuf) {
            step = 'auth';
            rawSocket.write(
              Buffer.concat([
                Buffer.from([0x01, usernameBuf.length]),
                usernameBuf,
                Buffer.from([passwordBuf.length]),
                passwordBuf,
              ]),
            );
            continue;
          }
          if (method === 0x00) {
            step = 'connect';
            sendConnectRequest();
            continue;
          }
          finishError(new Error(`SOCKS5 proxy rejected authentication method (0x${method.toString(16)})`));
          return;
        }

        if (step === 'auth') {
          if (rawBuf.length < 2) return;
          const status = rawBuf[1]!;
          rawBuf = rawBuf.subarray(2);
          if (status !== 0x00) {
            finishError(new Error(`SOCKS5 proxy authentication failed (status ${status})`));
            return;
          }
          step = 'connect';
          sendConnectRequest();
          continue;
        }

        // step === 'connect'
        if (rawBuf.length < 4) return;
        const ver = rawBuf[0]!;
        const rep = rawBuf[1]!;
        const atyp = rawBuf[3]!;
        if (ver !== 0x05) {
          finishError(new Error(`Invalid SOCKS5 reply version: ${ver}`));
          return;
        }
        if (rep !== 0x00) {
          finishError(new Error(`SOCKS5 CONNECT failed with reply code 0x${rep.toString(16)}`));
          return;
        }
        let headerLen = 0;
        if (atyp === 0x01) {
          headerLen = 10;
        } else if (atyp === 0x04) {
          headerLen = 22;
        } else if (atyp === 0x03) {
          if (rawBuf.length < 5) return;
          headerLen = 4 + 1 + rawBuf[4]! + 2;
        } else {
          finishError(new Error(`Unsupported SOCKS5 address type: 0x${atyp.toString(16)}`));
          return;
        }
        if (rawBuf.length < headerLen) return;

        const leftover = rawBuf.subarray(headerLen);
        settled = true;
        cleanup();
        if (leftover.length > 0) {
          rawSocket.pause();
          rawSocket.unshift(leftover);
        }

        if (!isSecure) {
          rawSocket.setTimeout(0);
          resolve(guardSocketHandoff(rawSocket));
          return;
        }

        void upgradeSocketToTls(rawSocket, targetHost, timeoutMs, rejectUnauthorized, signal).then(resolve, reject);
        return;
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    rawSocket.once('connect', onConnected);
    rawSocket.on('data', onData);
    rawSocket.once('error', finishError);
    rawSocket.once('close', onClose);
  });
}

function connectDirectSocket(
  targetHost: string,
  targetPort: number,
  isSecure: boolean,
  timeoutMs: number,
  family?: 4 | 6,
  rejectUnauthorized?: boolean,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    let settled = false;
    const socket: net.Socket = isSecure
      ? tls.connect({
          host: targetHost,
          port: targetPort,
          ...(family ? { family } : {}),
          ...(net.isIP(targetHost) === 0 ? { servername: targetHost } : {}),
          ...(rejectUnauthorized !== undefined ? { rejectUnauthorized } : {}),
        })
      : net.connect({
          host: targetHost,
          port: targetPort,
          ...(family ? { family } : {}),
        });

    const timer = setTimeout(() => {
      finishError(new Error(`WebSocket connect timed out (${targetHost}:${targetPort})`));
    }, timeoutMs);
    timer.unref?.();

    const readyEvent = isSecure ? 'secureConnect' : 'connect';
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener(readyEvent, onReady);
      socket.removeListener('error', finishError);
      socket.removeListener('close', onClose);
    };
    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onClose = () => finishError(new Error(`Socket closed during connect (${targetHost}:${targetPort})`));
    const onReady = () => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.setTimeout(0);
      resolve(guardSocketHandoff(socket));
    };

    socket.once(readyEvent, onReady);
    socket.once('error', finishError);
    socket.once('close', onClose);
  });
}

export interface ProxyAwareWebSocketOptions {
  readonly isWsl?: boolean;
  readonly wslHostIp?: () => string | undefined;
  readonly detectWslProxy?: (targetUrl: URL) => Promise<URL | undefined>;
  readonly proxyConnectTimeoutMs?: number;
  readonly directConnectTimeoutMs?: number;
  readonly rejectUnauthorized?: boolean;
  /** 仅测试用：强制跳过环回地址免代理规则，以验证本地 mock proxy 行为。 */
  readonly bypassLoopback?: boolean;
}

class ProxyAwareWebSocketAgent extends http.Agent {
  constructor(private readonly dial: () => Promise<net.Socket>) {
    super({ keepAlive: false });
  }

  override createConnection(
    _options: http.ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    void this.dial().then(
      (socket) => {
        try {
          claimHandoffSocket(socket);
        } catch (err) {
          (callback as ((err: Error | null, stream?: Duplex) => void) | undefined)?.(
            err instanceof Error ? err : new Error(String(err)),
          );
          return;
        }
        if (!callback) {
          socket.destroy();
          return;
        }
        callback(null, socket);
        socket.resume();
      },
      (err) =>
        (callback as ((err: Error | null, stream?: Duplex) => void) | undefined)?.(
          err instanceof Error ? err : new Error(String(err)),
        ),
    );
    return undefined;
  }
}

/**
 * 创建支持 HTTP CONNECT / SOCKS5 代理隧道、WSL2 宿主机代理自动探测与修复及代理不可达自动回退直连的 WebSocket 工厂：
 * - 显式传入自定义 `http.Agent`，避免 VS Code `@vscode/proxy-agent` 强行劫持全局 `http/https`
 *   导致本地代理未启动或 WSL2 回环代理不可达时直接报 `Failed to establish a socket connection to proxies`；
 * - 命中代理时先走原生 HTTP CONNECT 或 SOCKS5 隧道；若代理为 WSL2 回环地址（如 `127.0.0.1:7890`）且连接失败，
 *   自动改试 WSL2 Windows 宿主机网关 IP；仍不可达时自动回退直连（WSL2 优先 IPv4）。
 */
export function createProxyAwareWebSocket(
  getHttpProxy?: () => string | undefined,
  options?: ProxyAwareWebSocketOptions,
): (url: string, headers?: Record<string, string>) => WebSocket {
  const inWsl = options?.isWsl ?? isWslEnvironment();
  const resolveWslHost = options?.wslHostIp ?? detectWslHostIp;
  const resolveWslProxy = options?.detectWslProxy ?? detectWslWindowsProxy;
  const proxyTimeoutMs = options?.proxyConnectTimeoutMs ?? PROXY_WS_CONNECT_TIMEOUT_MS;
  const directTimeoutMs = options?.directConnectTimeoutMs ?? DIRECT_WS_CONNECT_TIMEOUT_MS;
  const rejectUnauthorized = options?.rejectUnauthorized;

  return (url: string, headers?: Record<string, string>): WebSocket => {
    const targetUrl = new URL(url);
    const isSecure = targetUrl.protocol === 'wss:' || targetUrl.protocol === 'https:';
    const targetHost = targetUrl.hostname.replace(/^\[|\]$/gu, '');
    const targetPort = targetUrl.port ? Number(targetUrl.port) : isSecure ? 443 : 80;

    const httpEquivalent = new URL(targetUrl.toString());
    httpEquivalent.protocol = isSecure ? 'https:' : 'http:';

    const resolveProxy = async (): Promise<URL | undefined> => {
      if (options?.bypassLoopback === false) {
        const raw =
          getHttpProxy?.()?.trim() ||
          (isSecure
            ? (process.env.HTTPS_PROXY ??
              process.env.https_proxy ??
              process.env.HTTP_PROXY ??
              process.env.http_proxy ??
              process.env.ALL_PROXY ??
              process.env.all_proxy)
            : (process.env.HTTP_PROXY ??
              process.env.http_proxy ??
              process.env.ALL_PROXY ??
              process.env.all_proxy)) ||
          '';
        if (raw.trim()) return parseProxyUrl(raw, 'http:');
        if (inWsl) return await resolveWslProxy(httpEquivalent).catch(() => undefined);
        return undefined;
      }
      const explicit = resolveHttpProxyUrl(httpEquivalent, getHttpProxy?.());
      if (explicit) return explicit;
      if (inWsl && !shouldBypassHttpProxy(httpEquivalent)) {
        return await resolveWslProxy(httpEquivalent).catch(() => undefined);
      }
      return undefined;
    };

    const connectViaProxy = (proxyUrl: URL): Promise<net.Socket> =>
      isSocksProxyProtocol(proxyUrl.protocol)
        ? connectViaSocks5Tunnel(proxyUrl, targetHost, targetPort, isSecure, proxyTimeoutMs, rejectUnauthorized)
        : connectViaHttpProxyTunnel(proxyUrl, targetHost, targetPort, isSecure, proxyTimeoutMs, rejectUnauthorized);

    const dialDirect = async (): Promise<net.Socket> => {
      if (inWsl && net.isIP(targetHost) === 0) {
        try {
          return await connectDirectSocket(targetHost, targetPort, isSecure, directTimeoutMs, 4, rejectUnauthorized);
        } catch {
          // fall through to default family
        }
      }
      return await connectDirectSocket(targetHost, targetPort, isSecure, directTimeoutMs, undefined, rejectUnauthorized);
    };

    const dial = async (): Promise<net.Socket> => {
      const proxyUrl = await resolveProxy();
      if (proxyUrl) {
        let lastProxyErr: unknown;
        try {
          return await connectViaProxy(proxyUrl);
        } catch (proxyErr) {
          lastProxyErr = proxyErr;
          if (inWsl && isLoopbackHost(proxyUrl.hostname)) {
            const hostIp = resolveWslHost();
            if (hostIp && hostIp !== proxyUrl.hostname) {
              const wslProxyUrl = new URL(proxyUrl.toString());
              wslProxyUrl.hostname = hostIp;
              try {
                return await connectViaProxy(wslProxyUrl);
              } catch (wslErr) {
                lastProxyErr = wslErr;
              }
            }
          }
        }
        try {
          return await dialDirect();
        } catch {
          throw lastProxyErr;
        }
      }
      return await dialDirect();
    };

    const agent = new ProxyAwareWebSocketAgent(dial);
    return new WebSocket(url, {
      agent,
      ...(headers ? { headers } : {}),
      ...(rejectUnauthorized !== undefined ? { rejectUnauthorized } : {}),
    });
  };
}
