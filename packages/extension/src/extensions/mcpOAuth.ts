/**
 * 远程 MCP 服务器一键 OAuth 2.1（PKCE S256 + RFC 9728/8414 自动发现 + RFC 7591 动态客户端注册）。
 *
 * 严格遵循多环境与安全约束：
 * - 所有外网请求通过注入的 `fetchImpl`（`createProxyAwareFetch`）与 `AbortSignal.timeout` 执行；
 * - 本地回调服务绑定 `127.0.0.1:0`（兼容 WSL2 localhostForwarding），定时器调用 `.unref?.()`；
 * - 令牌仅存于宿主 `SecretStore`（`harnessDeck.mcp.oauth.<serverId>`），永不写入明文设置或前端快照。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpServerConfig } from '@harness-deck/shared';
import type { SecretStore } from '../host/HostPlatform.ts';
import { describeFetchError, type FetchLike } from '../providers/proxyFetch.ts';

const OAUTH_SECRET_PREFIX = 'harnessDeck.mcp.oauth.';
const DISCOVERY_TIMEOUT_MS = 15_000;
const TOKEN_TIMEOUT_MS = 20_000;
const CALLBACK_TIMEOUT_MS = 5 * 60_000;
const REFRESH_SKEW_MS = 60_000;

export interface ParsedWwwAuthenticate {
  readonly scheme: string;
  readonly resourceMetadata?: string;
  readonly scope?: string;
  readonly realm?: string;
}

export interface DiscoveredMcpOAuthMetadata {
  readonly resource: string;
  readonly authorizationServer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint?: string;
  readonly scope?: string;
}

export interface StoredMcpOAuthToken {
  readonly accessToken: string;
  readonly tokenType: string;
  readonly refreshToken?: string;
  readonly expiresAt?: number;
  readonly scope?: string;
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly resource: string;
  readonly updatedAt: number;
}

export interface McpOAuthSummary {
  readonly authorized: true;
  readonly expiresAt?: number;
  readonly scope?: string;
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function sha256Base64Url(input: string): string {
  return base64Url(createHash('sha256').update(input, 'utf8').digest());
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

/** 校验 OAuth 端点 URL：仅允许 https，或本地回环开发环境的 http，防止恶意 MCP 诱导打开 file:// / vscode:// 等危险协议。 */
export function assertSafeOAuthEndpointUrl(raw: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid OAuth ${label} URL`);
  }
  if (parsed.protocol === 'https:') {
    return parsed.toString();
  }
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) {
    return parsed.toString();
  }
  throw new Error(`Unsafe OAuth ${label} URL protocol "${parsed.protocol}" (HTTPS required)`);
}

function trySafeOAuthUrl(raw: string, base?: string): string | undefined {
  try {
    const resolved = base ? new URL(raw, base).toString() : raw;
    return assertSafeOAuthEndpointUrl(resolved, 'metadata');
  } catch {
    return undefined;
  }
}

/** 解析 RFC 6750 / RFC 9728 `WWW-Authenticate` 响应头。 */
export function parseWwwAuthenticateHeader(header: string | null | undefined): ParsedWwwAuthenticate | undefined {
  const raw = header?.trim();
  if (!raw) return undefined;
  const schemeMatch = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)\s*(.*)$/u.exec(raw);
  if (!schemeMatch) return undefined;
  const scheme = schemeMatch[1] ?? '';
  const rest = schemeMatch[2] ?? '';
  const params: Record<string, string> = {};
  const paramRe = /([A-Za-z0-9_-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^\s,]+))/gu;
  let match: RegExpExecArray | null;
  while ((match = paramRe.exec(rest)) !== null) {
    const key = (match[1] ?? '').toLowerCase();
    const val = (match[2] ?? match[3] ?? '').replace(/\\(.)/gu, '$1').trim();
    if (key && val) params[key] = val;
  }
  return {
    scheme,
    ...(params.resource_metadata ? { resourceMetadata: params.resource_metadata } : {}),
    ...(params.scope ? { scope: params.scope } : {}),
    ...(params.realm ? { realm: params.realm } : {}),
  };
}

async function fetchJsonOptional(
  url: string,
  fetchImpl: FetchLike,
): Promise<Record<string, unknown> | undefined> {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as unknown;
    return data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** 按 RFC 9728（受保护资源元数据）与 RFC 8414 / OIDC 自动发现 MCP OAuth 端点。 */
export async function discoverMcpOAuthMetadata(opts: {
  readonly serverUrl: string;
  readonly wwwAuthenticate?: string;
  readonly fetchImpl: FetchLike;
}): Promise<DiscoveredMcpOAuthMetadata> {
  const safeServerUrl = assertSafeOAuthEndpointUrl(opts.serverUrl, 'server');
  const parsedUrl = new URL(safeServerUrl);
  const origin = parsedUrl.origin;
  const pathSuffix = parsedUrl.pathname && parsedUrl.pathname !== '/' ? parsedUrl.pathname.replace(/\/+$/u, '') : '';
  const challenge = parseWwwAuthenticateHeader(opts.wwwAuthenticate);

  const prmCandidates: string[] = [];
  if (challenge?.resourceMetadata) {
    const safeHint = trySafeOAuthUrl(challenge.resourceMetadata, origin);
    if (safeHint) prmCandidates.push(safeHint);
  }
  if (pathSuffix) {
    prmCandidates.push(`${origin}/.well-known/oauth-protected-resource${pathSuffix}`);
  }
  prmCandidates.push(`${origin}/.well-known/oauth-protected-resource`);

  let resource = safeServerUrl;
  let authServerOrigin = origin;
  let discoveredScope = challenge?.scope;

  for (const candidate of prmCandidates) {
    const meta = await fetchJsonOptional(candidate, opts.fetchImpl);
    if (!meta) continue;
    if (typeof meta.resource === 'string' && meta.resource.trim()) {
      const safeRes = trySafeOAuthUrl(meta.resource.trim());
      if (safeRes) resource = meta.resource.trim();
    }
    if (Array.isArray(meta.authorization_servers)) {
      const first = meta.authorization_servers.find(
        (s): s is string => typeof s === 'string' && s.trim().length > 0 && Boolean(trySafeOAuthUrl(s.trim())),
      );
      if (first) authServerOrigin = first.trim().replace(/\/+$/u, '');
    }
    if (!discoveredScope && Array.isArray(meta.scopes_supported)) {
      const scopes = meta.scopes_supported.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
      if (scopes.length > 0) discoveredScope = scopes.join(' ');
    }
    break;
  }

  const asUrl = new URL(assertSafeOAuthEndpointUrl(authServerOrigin, 'authorization_server'));
  const asPath = asUrl.pathname && asUrl.pathname !== '/' ? asUrl.pathname.replace(/\/+$/u, '') : '';
  const asCandidates = [
    ...(asPath ? [`${asUrl.origin}/.well-known/oauth-authorization-server${asPath}`] : []),
    `${asUrl.origin}/.well-known/oauth-authorization-server`,
    ...(asPath ? [`${asUrl.origin}/.well-known/openid-configuration${asPath}`] : []),
    `${asUrl.origin}/.well-known/openid-configuration`,
    `${authServerOrigin}/.well-known/openid-configuration`,
  ];

  for (const candidate of asCandidates) {
    const meta = await fetchJsonOptional(candidate, opts.fetchImpl);
    if (!meta) continue;
    const rawAuthEndpoint = typeof meta.authorization_endpoint === 'string' ? meta.authorization_endpoint.trim() : '';
    const rawTokenEndpoint = typeof meta.token_endpoint === 'string' ? meta.token_endpoint.trim() : '';
    if (!rawAuthEndpoint || !rawTokenEndpoint) continue;
    const authorizationEndpoint = assertSafeOAuthEndpointUrl(rawAuthEndpoint, 'authorization_endpoint');
    const tokenEndpoint = assertSafeOAuthEndpointUrl(rawTokenEndpoint, 'token_endpoint');
    const rawRegistration =
      typeof meta.registration_endpoint === 'string' && meta.registration_endpoint.trim()
        ? meta.registration_endpoint.trim()
        : undefined;
    const registrationEndpoint = rawRegistration
      ? assertSafeOAuthEndpointUrl(rawRegistration, 'registration_endpoint')
      : undefined;
    if (!discoveredScope && Array.isArray(meta.scopes_supported)) {
      const scopes = meta.scopes_supported.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
      if (scopes.length > 0) discoveredScope = scopes.slice(0, 6).join(' ');
    }
    return {
      resource,
      authorizationServer: authServerOrigin,
      authorizationEndpoint,
      tokenEndpoint,
      ...(registrationEndpoint ? { registrationEndpoint } : {}),
      ...(discoveredScope ? { scope: discoveredScope } : {}),
    };
  }

  // 兜底：部分轻量 MCP 服务直接暴露标准 /authorize 与 /token 路径
  return {
    resource,
    authorizationServer: authServerOrigin,
    authorizationEndpoint: assertSafeOAuthEndpointUrl(`${authServerOrigin}/authorize`, 'authorization_endpoint'),
    tokenEndpoint: assertSafeOAuthEndpointUrl(`${authServerOrigin}/token`, 'token_endpoint'),
    ...(discoveredScope ? { scope: discoveredScope } : {}),
  };
}

/** RFC 7591 动态客户端注册（DCR）。 */
export async function registerMcpOAuthClient(opts: {
  readonly registrationEndpoint: string;
  readonly redirectUri: string;
  readonly clientName: string;
  readonly fetchImpl: FetchLike;
}): Promise<{ readonly clientId: string; readonly clientSecret?: string }> {
  const res = await opts.fetchImpl(opts.registrationEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      client_name: opts.clientName,
      redirect_uris: [opts.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`OAuth dynamic client registration failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}`);
  }
  const data = (await res.json()) as { client_id?: unknown; client_secret?: unknown };
  if (typeof data.client_id !== 'string' || !data.client_id.trim()) {
    throw new Error('OAuth dynamic client registration response missing client_id');
  }
  return {
    clientId: data.client_id.trim(),
    ...(typeof data.client_secret === 'string' && data.client_secret.trim()
      ? { clientSecret: data.client_secret.trim() }
      : {}),
  };
}

function renderCallbackHtml(ok: boolean, title: string, detail: string): string {
  const accent = ok ? '#15803d' : '#b91c1c';
  const esc = (s: string) =>
    s.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;');
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a}
.card{max-width:440px;padding:28px 32px;border-radius:16px;background:#fff;box-shadow:0 8px 30px rgba(15,23,42,.08);border:1px solid #e2e8f0}
h1{font-size:18px;margin:0 0 8px;color:${accent}}p{font-size:14px;line-height:1.5;margin:0;color:#475569}</style>
</head>
<body><div class="card"><h1>${esc(title)}</h1><p>${esc(detail)}</p></div></body></html>`;
}

export interface LoopbackMcpOAuthHandle {
  readonly promise: Promise<StoredMcpOAuthToken>;
  readonly cancel: () => void;
}

/** 启动一次完整的 MCP OAuth 2.1（PKCE + 可选 DCR + 本地回环回调）授权流程。 */
export function startMcpLoopbackOAuth(opts: {
  readonly serverName: string;
  readonly serverUrl: string;
  readonly wwwAuthenticate?: string;
  readonly clientId?: string;
  readonly scopes?: readonly string[];
  readonly fetchImpl: FetchLike;
  readonly onPhase?: (phase: 'discovering' | 'waiting_browser' | 'exchanging', authUrl?: string) => void;
}): LoopbackMcpOAuthHandle {
  let server: Server | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let rejectPending: ((err: Error) => void) | undefined;

  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (server) {
      try {
        server.close();
      } catch {
        // ignore
      }
      server = undefined;
    }
  };

  const cancel = () => {
    cancelled = true;
    cleanup();
    rejectPending?.(new Error('OAuth authorization cancelled'));
  };

  const promise = (async (): Promise<StoredMcpOAuthToken> => {
    opts.onPhase?.('discovering');
    const meta = await discoverMcpOAuthMetadata({
      serverUrl: opts.serverUrl,
      wwwAuthenticate: opts.wwwAuthenticate,
      fetchImpl: opts.fetchImpl,
    });
    if (cancelled) throw new Error('OAuth authorization cancelled');

    const codeVerifier = base64Url(randomBytes(32));
    const codeChallenge = sha256Base64Url(codeVerifier);
    const state = base64Url(randomBytes(24));

    const callbackCodePromise = new Promise<{ readonly code: string; readonly redirectUri: string }>((resolve, reject) => {
      rejectPending = reject;
      const srv = createServer((req, res) => {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== '/callback') {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        const errorParam = reqUrl.searchParams.get('error');
        const errorDesc = reqUrl.searchParams.get('error_description');
        const returnedState = reqUrl.searchParams.get('state') ?? '';
        const code = reqUrl.searchParams.get('code') ?? '';

        if (errorParam) {
          const msg = errorDesc ? `${errorParam}: ${errorDesc}` : errorParam;
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderCallbackHtml(false, 'MCP OAuth Failed', msg));
          cleanup();
          reject(new Error(msg));
          return;
        }
        if (!code || !constantTimeEquals(returnedState, state)) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderCallbackHtml(false, 'Invalid OAuth Callback', 'Missing authorization code or state mismatch.'));
          cleanup();
          reject(new Error('OAuth callback state mismatch or missing authorization code'));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderCallbackHtml(true, 'MCP Connected', `Authorized ${opts.serverName}. You can close this tab and return to Halo.`));
        const addr = srv.address() as AddressInfo | null;
        const redirectUri = `http://127.0.0.1:${addr?.port ?? 0}/callback`;
        cleanup();
        resolve({ code, redirectUri });
      });
      server = srv;
      srv.on('error', (err) => {
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
      srv.listen(0, '127.0.0.1', () => {
        if (cancelled) {
          cleanup();
          reject(new Error('OAuth authorization cancelled'));
          return;
        }
        void (async () => {
          try {
            const addr = srv.address() as AddressInfo;
            const redirectUri = `http://127.0.0.1:${addr.port}/callback`;

            let clientId = opts.clientId?.trim() || '';
            let clientSecret: string | undefined;
            if (!clientId) {
              if (!meta.registrationEndpoint) {
                throw new Error(
                  'MCP server does not support Dynamic Client Registration (RFC 7591). Please configure a Client ID or Bearer header manually.',
                );
              }
              const registered = await registerMcpOAuthClient({
                registrationEndpoint: meta.registrationEndpoint,
                redirectUri,
                clientName: `Halo (${opts.serverName})`,
                fetchImpl: opts.fetchImpl,
              });
              clientId = registered.clientId;
              clientSecret = registered.clientSecret;
            }
            if (cancelled) throw new Error('OAuth authorization cancelled');

            const scopeStr =
              opts.scopes && opts.scopes.length > 0 ? opts.scopes.join(' ') : meta.scope;
            const authUrlObj = new URL(meta.authorizationEndpoint);
            authUrlObj.searchParams.set('response_type', 'code');
            authUrlObj.searchParams.set('client_id', clientId);
            authUrlObj.searchParams.set('redirect_uri', redirectUri);
            authUrlObj.searchParams.set('code_challenge', codeChallenge);
            authUrlObj.searchParams.set('code_challenge_method', 'S256');
            authUrlObj.searchParams.set('state', state);
            authUrlObj.searchParams.set('resource', meta.resource);
            if (scopeStr) authUrlObj.searchParams.set('scope', scopeStr);

            // Stash resolved client credentials on server instance for token exchange
            (srv as Server & { _haloClientId?: string; _haloClientSecret?: string })._haloClientId = clientId;
            (srv as Server & { _haloClientId?: string; _haloClientSecret?: string })._haloClientSecret = clientSecret;

            opts.onPhase?.('waiting_browser', authUrlObj.toString());

            timer = setTimeout(() => {
              cleanup();
              reject(new Error('OAuth authorization timed out waiting for browser callback'));
            }, CALLBACK_TIMEOUT_MS);
            timer.unref?.();
          } catch (err) {
            cleanup();
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        })();
      });
    });

    const srvRef = server as (Server & { _haloClientId?: string; _haloClientSecret?: string }) | undefined;
    const { code, redirectUri } = await callbackCodePromise;
    if (cancelled) throw new Error('OAuth authorization cancelled');

    opts.onPhase?.('exchanging');
    const resolvedClientId = srvRef?._haloClientId ?? opts.clientId?.trim() ?? '';
    const resolvedClientSecret = srvRef?._haloClientSecret;

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: resolvedClientId,
      code_verifier: codeVerifier,
      resource: meta.resource,
    });
    if (resolvedClientSecret) {
      form.set('client_secret', resolvedClientSecret);
    }

    let tokenRes: Response;
    try {
      tokenRes = await opts.fetchImpl(meta.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`OAuth token exchange failed: ${describeFetchError(err)}`);
    }
    if (!tokenRes.ok) {
      const detail = (await tokenRes.text().catch(() => '')).slice(0, 200);
      throw new Error(`OAuth token exchange failed (HTTP ${tokenRes.status})${detail ? `: ${detail}` : ''}`);
    }
    const payload = (await tokenRes.json()) as {
      access_token?: unknown;
      token_type?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
      scope?: unknown;
    };
    if (typeof payload.access_token !== 'string' || !payload.access_token.trim()) {
      throw new Error('OAuth token response missing access_token');
    }
    const expiresIn = typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? payload.expires_in
      : undefined;
    return {
      accessToken: payload.access_token.trim(),
      tokenType: typeof payload.token_type === 'string' && payload.token_type.trim() ? payload.token_type.trim() : 'Bearer',
      ...(typeof payload.refresh_token === 'string' && payload.refresh_token.trim()
        ? { refreshToken: payload.refresh_token.trim() }
        : {}),
      ...(expiresIn !== undefined ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
      ...(typeof payload.scope === 'string' && payload.scope.trim() ? { scope: payload.scope.trim() } : {}),
      tokenEndpoint: meta.tokenEndpoint,
      clientId: resolvedClientId,
      ...(resolvedClientSecret ? { clientSecret: resolvedClientSecret } : {}),
      resource: meta.resource,
      updatedAt: Date.now(),
    };
  })();

  return { promise, cancel };
}

/** 使用 refresh_token 刷新已保存的 MCP OAuth 令牌。 */
export async function refreshMcpOAuthToken(opts: {
  readonly record: StoredMcpOAuthToken;
  readonly fetchImpl: FetchLike;
}): Promise<StoredMcpOAuthToken | undefined> {
  if (!opts.record.refreshToken) return undefined;
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: opts.record.refreshToken,
    client_id: opts.record.clientId,
    resource: opts.record.resource,
  });
  if (opts.record.clientSecret) {
    form.set('client_secret', opts.record.clientSecret);
  }
  const res = await opts.fetchImpl(opts.record.tokenEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: form.toString(),
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  });
  if (!res.ok) return undefined;
  const payload = (await res.json()) as {
    access_token?: unknown;
    token_type?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
    scope?: unknown;
  };
  if (typeof payload.access_token !== 'string' || !payload.access_token.trim()) return undefined;
  const expiresIn = typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) && payload.expires_in > 0
    ? payload.expires_in
    : undefined;
  return {
    ...opts.record,
    accessToken: payload.access_token.trim(),
    tokenType: typeof payload.token_type === 'string' && payload.token_type.trim() ? payload.token_type.trim() : opts.record.tokenType,
    refreshToken:
      typeof payload.refresh_token === 'string' && payload.refresh_token.trim()
        ? payload.refresh_token.trim()
        : opts.record.refreshToken,
    ...(expiresIn !== undefined ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
    ...(typeof payload.scope === 'string' && payload.scope.trim() ? { scope: payload.scope.trim() } : {}),
    updatedAt: Date.now(),
  };
}

/** 管理所有远程 MCP 服务器的 OAuth 令牌持久化、自动刷新与请求头注入。 */
export class McpOAuthStore {
  private readonly summaries = new Map<string, McpOAuthSummary>();

  constructor(private readonly secrets: SecretStore) {}

  private key(serverId: string): string {
    return `${OAUTH_SECRET_PREFIX}${serverId}`;
  }

  getSummary(serverId: string): McpOAuthSummary | undefined {
    return this.summaries.get(serverId);
  }

  async hydrateSummaries(serverIds: readonly string[]): Promise<void> {
    await Promise.all(
      serverIds.map(async (id) => {
        const rec = await this.get(id);
        if (rec) {
          this.summaries.set(id, {
            authorized: true,
            ...(rec.expiresAt !== undefined ? { expiresAt: rec.expiresAt } : {}),
            ...(rec.scope ? { scope: rec.scope } : {}),
          });
        } else {
          this.summaries.delete(id);
        }
      }),
    );
  }

  async get(serverId: string): Promise<StoredMcpOAuthToken | undefined> {
    const raw = await this.secrets.get(this.key(serverId));
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as Partial<StoredMcpOAuthToken>;
      if (!parsed.accessToken || !parsed.tokenEndpoint || !parsed.clientId) return undefined;
      return parsed as StoredMcpOAuthToken;
    } catch {
      return undefined;
    }
  }

  async save(serverId: string, record: StoredMcpOAuthToken): Promise<void> {
    await this.secrets.store(this.key(serverId), JSON.stringify(record));
    this.summaries.set(serverId, {
      authorized: true,
      ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
      ...(record.scope ? { scope: record.scope } : {}),
    });
  }

  async delete(serverId: string): Promise<void> {
    await this.secrets.delete(this.key(serverId));
    this.summaries.delete(serverId);
  }

  /** 获取有效访问令牌；临近过期且有 refresh_token 时自动刷新并回写。 */
  async resolveAccessToken(serverId: string, fetchImpl: FetchLike): Promise<StoredMcpOAuthToken | undefined> {
    const rec = await this.get(serverId);
    if (!rec) {
      this.summaries.delete(serverId);
      return undefined;
    }
    this.summaries.set(serverId, {
      authorized: true,
      ...(rec.expiresAt !== undefined ? { expiresAt: rec.expiresAt } : {}),
      ...(rec.scope ? { scope: rec.scope } : {}),
    });
    const expiringSoon = rec.expiresAt !== undefined && Date.now() >= rec.expiresAt - REFRESH_SKEW_MS;
    if (expiringSoon && rec.refreshToken) {
      try {
        const refreshed = await refreshMcpOAuthToken({ record: rec, fetchImpl });
        if (refreshed) {
          await this.save(serverId, refreshed);
          return refreshed;
        }
      } catch {
        // fallback to existing token so caller surfaces real 401 if expired
      }
    }
    return rec;
  }

  /** 将已授权的 OAuth Bearer 令牌动态注入远程 MCP 服务器配置（不修改持久化设置）。 */
  async applyToServers(
    servers: readonly McpServerConfig[],
    fetchImpl: FetchLike,
  ): Promise<readonly McpServerConfig[]> {
    return Promise.all(
      servers.map(async (server) => {
        if (server.transport === 'stdio' || !server.url) return server;
        const token = await this.resolveAccessToken(server.id, fetchImpl);
        if (!token) return server;
        const cleanedHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(server.headers ?? {})) {
          if (k.toLowerCase() !== 'authorization') cleanedHeaders[k] = v;
        }
        return {
          ...server,
          headers: {
            ...cleanedHeaders,
            Authorization: `Bearer ${token.accessToken}`,
          },
        };
      }),
    );
  }
}
