/**
 * 支持 HTTP CONNECT / SOCKS5 代理隧道、WSL2 宿主机代理探测与回退直连的 WebSocket 工厂。
 */
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import WebSocket from 'ws';
import {
  claimHandoffSocket,
  connectDirectSocket,
  connectViaHttpProxyTunnel,
  connectViaSocks5Tunnel,
} from './proxyTunnels.ts';
import {
  detectWslHostIp,
  detectWslWindowsProxy,
  isLoopbackHost,
  isSocksProxyProtocol,
  isWslEnvironment,
  parseProxyUrl,
  resolveConfiguredOrEnvProxyRaw,
  resolveHttpProxyUrl,
  shouldBypassHttpProxy,
} from './wslWindowsProxy.ts';

const PROXY_WS_CONNECT_TIMEOUT_MS = 3_500;
const DIRECT_WS_CONNECT_TIMEOUT_MS = 10_000;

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
        const raw = resolveConfiguredOrEnvProxyRaw(isSecure, getHttpProxy?.());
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
