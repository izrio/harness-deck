/**
 * WSL2 与 Windows 宿主机系统代理探测、网关 IP 识别与 `NO_PROXY` / `ProxyOverride` 规则匹配。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { isWslEnvironment, resolveWslWindowsSpawnSpec } from '../../runtime/wsl.ts';

export { isWslEnvironment };

const WSL_WINDOWS_PROXY_CACHE_TTL_MS = 15_000;
const WSL_WINDOWS_PROXY_PROBE_TIMEOUT_MS = 1_500;
const WSL_UNREACHABLE_AUTO_PROXY_TTL_MS = 30_000;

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
  if (process.platform !== 'linux' || !isWslEnvironment()) return undefined;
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

export function isLoopbackHost(hostname: string): boolean {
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

export function resolveConfiguredOrEnvProxyRaw(isHttps: boolean, configuredProxy?: string): string {
  return (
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
    ''
  );
}

export function resolveHttpProxyUrl(targetUrl: URL, configuredProxy?: string): URL | undefined {
  if (shouldBypassHttpProxy(targetUrl)) return undefined;
  const raw = resolveConfiguredOrEnvProxyRaw(targetUrl.protocol === 'https:', configuredProxy);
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
  const enabled = enableRaw
    ? Number.parseInt(enableRaw, enableRaw.startsWith('0x') || enableRaw.startsWith('0X') ? 16 : 10) !== 0
    : false;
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
export function selectWindowsSystemProxyUrl(
  config: WindowsSystemProxyConfig | undefined,
  targetUrl: URL,
): URL | undefined {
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

let cachedWslWindowsProxy:
  | { readonly expiresAt: number; readonly config: WindowsSystemProxyConfig | undefined }
  | undefined;
let inflightWslWindowsProxyProbe: Promise<WindowsSystemProxyConfig | undefined> | undefined;
const unreachableWslAutoProxies = new Map<string, number>();

export function isWslAutoProxyMarkedUnreachable(proxyUrl: URL, now = Date.now()): boolean {
  const expiresAt = unreachableWslAutoProxies.get(proxyUrl.origin);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    unreachableWslAutoProxies.delete(proxyUrl.origin);
    return false;
  }
  return true;
}

export function markWslAutoProxyUnreachable(proxyUrl: URL, now = Date.now()): void {
  unreachableWslAutoProxies.set(proxyUrl.origin, now + WSL_UNREACHABLE_AUTO_PROXY_TTL_MS);
}

export function resetWslWindowsProxyCache(): void {
  cachedWslWindowsProxy = undefined;
  inflightWslWindowsProxyProbe = undefined;
  unreachableWslAutoProxies.clear();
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

function canTcpConnect(host: string, port: number, timeoutMs = 350): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise(ok);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/**
 * 探测 WSL2 下实际可连通的 Windows 宿主机 HTTP(S) 代理地址（兼容 Mirrored `127.0.0.1` 与 NAT 网关 IP）：
 * 仅在验证端口实际可连通时才返回，避免向子进程注入不可达代理导致 CLI 断网。
 */
export async function resolveReachableWslHttpProxy(targetUrl: URL): Promise<string | undefined> {
  const detected = await detectWslWindowsProxy(targetUrl).catch(() => undefined);
  if (!detected || (detected.protocol !== 'http:' && detected.protocol !== 'https:')) return undefined;
  const port = Number(detected.port || (detected.protocol === 'https:' ? 443 : 80));
  if (!Number.isFinite(port) || port <= 0) return undefined;

  if (await canTcpConnect(detected.hostname, port)) {
    return detected.toString().replace(/\/$/u, '');
  }
  if (isLoopbackHost(detected.hostname)) {
    const hostIp = detectWslHostIp();
    if (hostIp && hostIp !== detected.hostname && (await canTcpConnect(hostIp, port))) {
      const viaHost = new URL(detected.toString());
      viaHost.hostname = hostIp;
      return viaHost.toString().replace(/\/$/u, '');
    }
  }
  return undefined;
}
