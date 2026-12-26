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
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import type { ProviderConfig } from '@harness-deck/shared';
import {
  claimHandoffSocket,
  connectViaHttpProxyTunnel,
  connectViaSocks5Tunnel,
  proxyAuthHeader,
} from './proxy/proxyTunnels.ts';
import {
  detectWslHostIp,
  detectWslWindowsProxy,
  isLoopbackHost,
  isSocksProxyProtocol,
  isWslAutoProxyMarkedUnreachable,
  isWslEnvironment,
  markWslAutoProxyUnreachable,
  parseProxyUrl,
  resolveConfiguredOrEnvProxyRaw,
  resolveHttpProxyUrl,
  shouldBypassHttpProxy,
} from './proxy/wslWindowsProxy.ts';

export {
  detectWslHostIp,
  detectWslWindowsProxy,
  isSocksProxyProtocol,
  isWslEnvironment,
  matchesWindowsProxyOverride,
  parseProcNetRouteGateway,
  parseProxyUrl,
  parseWindowsInternetSettingsProxy,
  resetWslWindowsProxyCache,
  resolveHttpProxyUrl,
  selectWindowsSystemProxyUrl,
  shouldBypassHttpProxy,
  type WindowsSystemProxyConfig,
} from './proxy/wslWindowsProxy.ts';
export { createProxyAwareWebSocket, type ProxyAwareWebSocketOptions } from './proxy/proxyWebSocket.ts';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

const MAX_REDIRECTS = 5;
const FALLBACK_TIMEOUT_MS = 10_000;
const PROXY_CONNECT_TIMEOUT_MS = 4_000;

/** 展开 Node `fetch failed` 的嵌套 `cause` / `AggregateError`，输出可读错误详情。 */
export function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts: string[] = [];
  const seen = new Set<string>();
  const push = (text: string | undefined) => {
    const clean = text?.trim();
    if (!clean || seen.has(clean)) return;
    if (parts.some((existing) => existing.includes(clean))) return;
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

const directHttpAgent = new http.Agent({ keepAlive: false });
const directHttpsAgent = new https.Agent({ keepAlive: false });

/**
 * 直接通过 `new http.ClientRequest(...)` 发起底层请求，绕过 VS Code `@vscode/proxy-agent`
 * 对 `http.request` / `https.request` 的猴子补丁（默认 `http.proxySupport = "override"` 下，
 * 该补丁会强制丢弃 `agent: false` 甚至自定义 `Agent` 并替换为走宿主机代理的 `PacProxyAgent`，
 * 导致 WSL2 NAT 下代理隧道交接与直连回退全部被重新劫持到不可达的 `127.0.0.1:<port>`）。
 */
function createUnproxiedClientRequest(
  options: https.RequestOptions,
  callback: (res: http.IncomingMessage) => void,
): http.ClientRequest {
  return new http.ClientRequest(options as http.ClientRequestArgs, callback);
}

function prepareRequestHeadersAndBody(init?: RequestInit): {
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly bodyBuf: Buffer | undefined;
} {
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = normalizeHeaders(init?.headers);
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'accept-encoding')) {
    headers['accept-encoding'] = 'gzip, deflate, br';
  }
  const bodyBuf = bodyToBuffer(init?.body);
  if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
    headers['content-length'] = String(bodyBuf.byteLength);
  }
  return { method, headers, bodyBuf };
}

function requestViaTunnelSocket(
  targetUrl: URL,
  tunnelSocket: net.Socket,
  init?: RequestInit,
): Promise<Response> {
  const signal = init?.signal ?? undefined;
  const { method, headers, bodyBuf } = prepareRequestHeadersAndBody(init);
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
    // 使用 `new http.ClientRequest` + 自定义单套接字 Agent：
    // 1. 避开 Node 22 下 `agent: false` 忽略 `createConnection` 的问题；
    // 2. 绕过 VS Code `@vscode/proxy-agent`（`proxySupport: "override"`）对 `http.request`/`https.request` 的代理劫持。
    const req = createUnproxiedClientRequest(
      {
        protocol: isHttps ? 'https:' : 'http:',
        defaultPort: isHttps ? 443 : 80,
        host: targetHost,
        hostname: targetHost,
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
    const { method, headers, bodyBuf } = prepareRequestHeadersAndBody(init);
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
      const isProxyHttps = proxyUrl.protocol === 'https:';
      const req = createUnproxiedClientRequest(
        {
          protocol: isProxyHttps ? 'https:' : 'http:',
          defaultPort: isProxyHttps ? 443 : 80,
          host: proxyHost,
          hostname: proxyHost,
          port: proxyPort,
          ...(isProxyHttps && net.isIP(proxyHost) === 0 ? { servername: proxyHost } : {}),
          agent: isProxyHttps ? directHttpsAgent : directHttpAgent,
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

async function followRedirects(
  targetUrl: URL,
  init: RequestInit | undefined,
  execute: (url: URL, reqInit?: RequestInit) => Promise<Response>,
  redirectDepth = 0,
): Promise<Response> {
  const res = await execute(targetUrl, init);
  if (init?.redirect !== 'manual' && isRedirectStatus(res.status) && redirectDepth < MAX_REDIRECTS) {
    const location = res.headers.get('location');
    if (location) {
      await res.body?.cancel().catch(() => undefined);
      const nextUrl = new URL(location, targetUrl);
      const nextInit = buildRedirectInit(targetUrl, nextUrl, res.status, init);
      return followRedirects(nextUrl, nextInit, execute, redirectDepth + 1);
    }
  }
  return res;
}

function fetchViaProxy(
  targetUrl: URL,
  proxyUrl: URL,
  init?: RequestInit,
  proxyTimeoutMs = PROXY_CONNECT_TIMEOUT_MS,
): Promise<Response> {
  const execute = (url: URL, reqInit?: RequestInit) =>
    isSocksProxyProtocol(proxyUrl.protocol)
      ? requestViaSocks5ProxyOnce(url, proxyUrl, reqInit, proxyTimeoutMs)
      : requestViaHttpProxyOnce(url, proxyUrl, reqInit, proxyTimeoutMs);
  return followRedirects(targetUrl, init, execute);
}

function requestDirectNodeOnce(
  targetUrl: URL,
  init?: RequestInit,
  family?: 4 | 6,
): Promise<Response> {
  const { method, headers, bodyBuf } = prepareRequestHeadersAndBody(init);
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
    const targetHost = targetUrl.hostname.replace(/^\[|\]$/gu, '');
    const req = createUnproxiedClientRequest(
      {
        protocol: isHttps ? 'https:' : 'http:',
        defaultPort: isHttps ? 443 : 80,
        host: targetHost,
        hostname: targetHost,
        port,
        ...(isHttps && net.isIP(targetHost) === 0 ? { servername: targetHost } : {}),
        agent: isHttps ? directHttpsAgent : directHttpAgent,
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

function fetchDirectNode(targetUrl: URL, init?: RequestInit, family?: 4 | 6): Promise<Response> {
  return followRedirects(targetUrl, init, (url, reqInit) => requestDirectNodeOnce(url, reqInit, family));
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

export interface ProxyAwareFetchOptions {
  readonly isElectron?: boolean;
  readonly isWsl?: boolean;
  readonly wslHostIp?: () => string | undefined;
  readonly detectWslProxy?: (targetUrl: URL) => Promise<URL | undefined>;
  readonly proxyConnectTimeoutMs?: number;
  readonly baseFetch?: FetchLike;
  /** 仅测试用：强制跳过环回地址免代理规则，以验证本地 mock proxy 行为。 */
  readonly bypassLoopback?: boolean;
}

export function createProxyAwareFetch(
  getHttpProxy?: () => string | undefined,
  options?: ProxyAwareFetchOptions,
): FetchLike {
  const isElectron = options?.isElectron ?? Boolean((process.versions as Record<string, string | undefined>).electron);
  const inWsl = options?.isWsl ?? isWslEnvironment();
  const resolveWslHost = options?.wslHostIp ?? detectWslHostIp;
  const useDefaultWslProxy = options?.detectWslProxy === undefined;
  const resolveWslProxy = options?.detectWslProxy ?? detectWslWindowsProxy;
  const proxyTimeoutMs = options?.proxyConnectTimeoutMs ?? PROXY_CONNECT_TIMEOUT_MS;
  const baseFetch: FetchLike = options?.baseFetch ?? ((input, init) => fetch(input, init));

  const resolveExplicitProxy = (targetUrl: URL): URL | undefined => {
    if (options?.bypassLoopback === false) {
      const raw = resolveConfiguredOrEnvProxyRaw(targetUrl.protocol === 'https:', getHttpProxy?.());
      return raw.trim() ? parseProxyUrl(raw, 'http:') : undefined;
    }
    return resolveHttpProxyUrl(targetUrl, getHttpProxy?.());
  };

  return async (input, init) => {
    const targetUrl = input instanceof URL ? input : new URL(String(input));
    let bypassedUnreachableWslProxy = false;

    if (!isElectron && (targetUrl.protocol === 'http:' || targetUrl.protocol === 'https:')) {
      const explicitProxy = resolveExplicitProxy(targetUrl);
      let proxyUrl = explicitProxy;
      let resolvedSource: 'explicit' | 'wsl-auto' | undefined = explicitProxy ? 'explicit' : undefined;

      if (!proxyUrl && inWsl && (options?.bypassLoopback === false || !shouldBypassHttpProxy(targetUrl))) {
        try {
          proxyUrl = await resolveWslProxy(targetUrl);
          if (proxyUrl) {
            if (useDefaultWslProxy && isWslAutoProxyMarkedUnreachable(proxyUrl)) {
              proxyUrl = undefined;
              bypassedUnreachableWslProxy = true;
            } else {
              resolvedSource = 'wsl-auto';
            }
          }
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
            const directRes = await fetchDirectNode(targetUrl, fallbackInit, 4);
            if (resolvedSource === 'wsl-auto' && useDefaultWslProxy) {
              markWslAutoProxyUnreachable(proxyUrl);
            }
            return directRes;
          } catch (directNodeErr) {
            if (isCallerManualAbort(init?.signal, directNodeErr)) throw directNodeErr;
            try {
              const directBaseRes = await baseFetch(input, withFreshFallbackSignal(fallbackInit));
              if (resolvedSource === 'wsl-auto' && useDefaultWslProxy) {
                markWslAutoProxyUnreachable(proxyUrl);
              }
              return directBaseRes;
            } catch (directBaseErr) {
              if (isCallerManualAbort(init?.signal, directBaseErr)) throw directBaseErr;
              if (resolvedSource === 'wsl-auto') {
                const directDetail = options?.baseFetch
                  ? describeFetchError(directBaseErr ?? directNodeErr)
                  : describeFetchError(directNodeErr);
                throw new Error(
                  `WSL2 Windows proxy (${triedProxies.join(' -> ')}) failed: ${describeFetchError(lastProxyErr)}; direct connection failed: ${directDetail}`,
                  { cause: lastProxyErr },
                );
              }
              throw proxyErr;
            }
          }
        }
      }
    }

    if (bypassedUnreachableWslProxy && (targetUrl.protocol === 'http:' || targetUrl.protocol === 'https:')) {
      try {
        return await fetchDirectNode(targetUrl, init, 4);
      } catch (directNodeErr) {
        if (isCallerManualAbort(init?.signal, directNodeErr)) throw directNodeErr;
        try {
          return await baseFetch(input, withFreshFallbackSignal(init));
        } catch {
          throw directNodeErr;
        }
      }
    }

    try {
      return await baseFetch(input, init);
    } catch (directErr) {
      if (isCallerManualAbort(init?.signal, directErr)) throw directErr;
      // Electron / VS Code 宿主下若系统/配置代理不可达（如 127.0.0.1:7890 未启动导致代理建连失败），回退直连
      if (
        isElectron &&
        isProxySocketFailure(directErr) &&
        (targetUrl.protocol === 'http:' || targetUrl.protocol === 'https:')
      ) {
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

/**
 * 按单服务商代理策略（`direct` 强制直连、`custom` 独立代理、`follow` 跟随全局）创建上游 `FetchLike`。
 */
export function createProviderProxyFetch(
  provider: Pick<ProviderConfig, 'proxyMode' | 'proxyUrl'>,
  getGlobalHttpProxy?: () => string | undefined,
  options?: ProxyAwareFetchOptions,
): FetchLike {
  if (provider.proxyMode === 'direct') {
    const inWsl = options?.isWsl ?? isWslEnvironment();
    const customBaseFetch = options?.baseFetch;
    return async (input, init) => {
      const targetUrl = input instanceof URL ? input : new URL(String(input));
      const isHttp = targetUrl.protocol === 'http:' || targetUrl.protocol === 'https:';

      if (customBaseFetch) {
        try {
          return await customBaseFetch(input, init);
        } catch (err) {
          if (isCallerManualAbort(init?.signal, err)) throw err;
          if (inWsl && isHttp) {
            try {
              return await fetchDirectNode(targetUrl, withFreshFallbackSignal(init), 4);
            } catch {
              throw err;
            }
          }
          throw err;
        }
      }

      if (!isHttp) {
        return fetch(input, init);
      }

      if (inWsl) {
        try {
          return await fetchDirectNode(targetUrl, init, 4);
        } catch (ipv4Err) {
          if (isCallerManualAbort(init?.signal, ipv4Err)) throw ipv4Err;
          try {
            return await fetchDirectNode(targetUrl, withFreshFallbackSignal(init));
          } catch {
            throw ipv4Err;
          }
        }
      }

      return fetchDirectNode(targetUrl, init);
    };
  }

  if (provider.proxyMode === 'custom') {
    const customUrl = provider.proxyUrl?.trim();
    if (customUrl && customUrl.includes('://') && parseProxyUrl(customUrl, 'http:')) {
      return createProxyAwareFetch(() => customUrl, {
        ...options,
        isElectron: false,
      });
    }
  }

  return createProxyAwareFetch(getGlobalHttpProxy, options);
}
