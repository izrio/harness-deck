/**
 * 远程桥接服务器的 HTTP 辅助函数与 API / 静态资源路由处理：
 * - 移动端 HTML Shell（含 CSP 与 PWA 元信息）
 * - MIME 类型映射、JSON 响应与限流 Body 读取
 * - `/api/health`、`/api/auth/session`、`/api/pair`、`/api/auth/handoff*`、`/api/logout` 及静态资源托管
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import {
  deriveE2eeSessionKey,
  generateE2eeKeyPair,
  type HostIdeKind,
  type RemoteRouteKind,
} from '@harness-deck/shared';
import {
  type DeviceAuthStore,
  parseCookieHeader,
  REMOTE_COOKIE_NAME,
  REMOTE_SESSION_MAX_AGE_SEC,
} from './DeviceAuthStore.ts';
import type { HandoffManager, PairingManager } from './PairingManager.ts';
import type { PushService } from './PushService.ts';

const MAX_PAIR_BODY_BYTES = 16 * 1024;
const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

const FALLBACK_MANIFEST = JSON.stringify({
  name: 'Halo',
  short_name: 'Halo',
  start_url: '/',
  display: 'standalone',
  background_color: '#18181b',
  theme_color: '#18181b',
});

const FALLBACK_SW = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));`;

export function contentTypeFor(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  switch (ext) {
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.html':
      return 'text/html; charset=utf-8';
    case '.webmanifest':
      return 'application/manifest+json; charset=utf-8';
    case '.json':
    case '.map':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.woff2':
      return 'font/woff2';
    case '.woff':
      return 'font/woff';
    default:
      return 'application/octet-stream';
  }
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

export async function readRawBody(req: IncomingMessage, maxBytes = MAX_WEBHOOK_BODY_BYTES): Promise<string> {
  return await new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        rejectBody(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolveBody(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => rejectBody(err));
  });
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_PAIR_BODY_BYTES,
): Promise<Record<string, unknown> | undefined> {
  const text = await readRawBody(req, maxBytes);
  try {
    const parsed: unknown = text ? JSON.parse(text) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function renderMobileHtml(hostKind: HostIdeKind, locale: 'zh' | 'en'): string {
  const safeLang = locale === 'zh' ? 'zh-CN' : 'en';
  const csp = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss: http: https:",
    "worker-src 'self'",
    "manifest-src 'self'",
  ].join('; ');
  return `<!doctype html>
<html lang="${safeLang}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#18181b">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/png" href="/icon-192.png">
<link rel="apple-touch-icon" href="/icon-192.png">
<link rel="stylesheet" href="/index.css">
<title>Halo</title>
<script>
window.__HARNESS_DECK_HOST__ = ${JSON.stringify(hostKind)};
window.__HARNESS_DECK_CLIENT_SURFACE__ = 'mobile-web';
</script>
</head>
<body>
<div id="root"></div>
<script type="module" src="/index.js"></script>
</body>
</html>`;
}

export function isSecureRequest(req: IncomingMessage): boolean {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https') {
    return true;
  }
  return Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

export async function serveStaticAsset(
  pathname: string,
  isHead: boolean,
  res: ServerResponse,
  webviewDistRoot?: string,
): Promise<void> {
  const cleanRel = pathname.replace(/^\/+/u, '');
  if (!cleanRel || cleanRel.includes('\0')) {
    res.writeHead(404);
    res.end();
    return;
  }

  if (webviewDistRoot) {
    const resolvedRoot = resolve(webviewDistRoot);
    const target = resolve(resolvedRoot, cleanRel);
    if (target.startsWith(`${resolvedRoot}${sep}`)) {
      try {
        const data = await readFile(target);
        res.writeHead(200, {
          'Content-Type': contentTypeFor(target),
          'Cache-Control':
            cleanRel === 'sw.js' || cleanRel === 'manifest.webmanifest' ? 'no-cache' : 'public, max-age=300',
        });
        res.end(isHead ? undefined : data);
        return;
      } catch {
        // fall through to built-in fallbacks / 404
      }
    }
  }

  if (cleanRel === 'manifest.webmanifest') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(isHead ? undefined : FALLBACK_MANIFEST);
    return;
  }
  if (cleanRel === 'sw.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(isHead ? undefined : FALLBACK_SW);
    return;
  }
  if (cleanRel === 'icon-192.svg') {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" fill="none"><rect x="1" y="1" width="126" height="126" rx="29" fill="#0F1F4E"/><ellipse cx="64" cy="64" rx="45" ry="30" transform="rotate(-38 64 64)" stroke="#DCE8FF" stroke-width="10"/><ellipse cx="64" cy="64" rx="27" ry="18" transform="rotate(-38 64 64)" stroke="#60C8FF" stroke-width="2.6"/><path d="M64 49L67.6 60.4L79 64L67.6 67.6L64 79L60.4 67.6L49 64L60.4 60.4Z" fill="#FFFFFF"/></svg>`;
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600' });
    res.end(isHead ? undefined : svg);
    return;
  }
  res.writeHead(404);
  res.end();
}

export interface RemoteWebhookParams {
  readonly ruleId: string;
  readonly rawBody: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly authenticatedByBearer?: boolean;
}

export interface RemoteWebhookResult {
  readonly ok: boolean;
  readonly statusCode: number;
  readonly triggered?: boolean;
  readonly reason?: string;
  readonly eventSummary?: string;
  readonly error?: string;
}

export type RemoteWebhookHandler = (params: RemoteWebhookParams) => Promise<RemoteWebhookResult>;

export interface RemoteHttpContext {
  readonly hostKind: HostIdeKind;
  readonly webviewDistRoot?: string;
  readonly locale: () => 'zh' | 'en';
  readonly pairing: PairingManager;
  readonly handoffs: HandoffManager;
  readonly deviceAuth: DeviceAuthStore;
  readonly pushService: PushService;
  readonly isRequestAuthorizedHost: (req: IncomingMessage) => boolean;
  readonly getRoutes: () => readonly { readonly kind: RemoteRouteKind; readonly url: string }[];
  readonly revokeDevice: (deviceId: string) => Promise<unknown>;
  readonly onStateChange: () => void;
  readonly onWebhook?: RemoteWebhookHandler;
  readonly verifyStaticBearer?: (req: IncomingMessage) => { readonly scope: import('@harness-deck/shared').RemoteScope } | undefined;
}

function flattenRequestHeaders(headers: IncomingMessage['headers']): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') {
      out[key.toLowerCase()] = value;
    } else if (Array.isArray(value)) {
      out[key.toLowerCase()] = value.join(', ');
    }
  }
  return out;
}

export async function handleRemoteHttpRequest(
  ctx: RemoteHttpContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const pathname = url.pathname;
  const method = (req.method ?? 'GET').toUpperCase();

  // Webhook route authenticates via HMAC/secret inside AutomationEventBus.dispatchWebhook (or valid bearer token)
  const webhookMatch = /^\/api\/webhooks\/([^/]+)$/u.exec(pathname);
  if (webhookMatch && method === 'POST') {
    if (!ctx.onWebhook) {
      sendJson(res, 404, { ok: false, error: 'Webhook handler not configured' });
      return;
    }
    let ruleId: string;
    try {
      ruleId = decodeURIComponent(webhookMatch[1]!);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid webhook rule id encoding' });
      return;
    }
    let rawBody: string;
    try {
      rawBody = await readRawBody(req, MAX_WEBHOOK_BODY_BYTES);
    } catch {
      sendJson(res, 413, { ok: false, error: 'Payload too large' });
      return;
    }
    const headers = flattenRequestHeaders(req.headers);
    const bearer = ctx.verifyStaticBearer?.(req);
    const bearerAuth = Boolean(bearer && bearer.scope !== 'read-only');
    try {
      const result = await ctx.onWebhook({
        ruleId,
        rawBody,
        headers,
        ...(bearerAuth ? { authenticatedByBearer: true } : {}),
      });
      const status =
        typeof result.statusCode === 'number' && result.statusCode >= 100 && result.statusCode <= 599
          ? result.statusCode
          : result.ok
            ? 200
            : 400;
      sendJson(res, status, result);
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (!ctx.isRequestAuthorizedHost(req)) {
    sendJson(res, 403, { ok: false, error: 'Forbidden Host or Origin' });
    return;
  }

  if (method === 'GET' && pathname === '/api/health') {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const corsHeaders: Record<string, string> = originHeader
      ? { 'Access-Control-Allow-Origin': originHeader, Vary: 'Origin' }
      : {};
    sendJson(res, 200, { ok: true, pairingActive: Boolean(ctx.pairing.current()) }, corsHeaders);
    return;
  }

  if (method === 'GET' && pathname === '/api/auth/session') {
    const cookies = parseCookieHeader(req.headers.cookie);
    const device = ctx.deviceAuth.verifyCookie(cookies[REMOTE_COOKIE_NAME]);
    if (!device) {
      const bearer = ctx.verifyStaticBearer?.(req);
      if (bearer) {
        sendJson(res, 200, {
          authenticated: true,
          deviceId: 'static-token',
          deviceName: 'Static Token',
          scope: bearer.scope,
          routes: ctx.getRoutes(),
        });
        return;
      }
      sendJson(res, 200, { authenticated: false, routes: ctx.getRoutes() });
      return;
    }
    sendJson(res, 200, {
      authenticated: true,
      device: { id: device.id, name: device.name, scope: device.scope },
      vapidPublicKey: ctx.pushService.getVapidPublicKey(),
      routes: ctx.getRoutes(),
    });
    return;
  }

  if (method === 'POST' && pathname === '/api/pair') {
    let body: Record<string, unknown> | undefined;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 413, { ok: false, error: 'Payload too large' });
      return;
    }
    const code = typeof body?.code === 'string' ? body.code : '';
    const deviceName = typeof body?.deviceName === 'string' ? body.deviceName : 'Mobile Browser';
    const clientPublicKey = typeof body?.clientPublicKey === 'string' ? body.clientPublicKey.trim() : '';
    const verified = ctx.pairing.verify(code);
    if (!verified.ok) {
      sendJson(res, 401, {
        ok: false,
        reason: verified.reason,
        ...(verified.remainingAttempts !== undefined ? { remainingAttempts: verified.remainingAttempts } : {}),
      });
      ctx.onStateChange();
      return;
    }
    const { device, cookieValue } = await ctx.deviceAuth.issueDevice(deviceName, verified.scope);
    let e2eeResp: { readonly hostPublicKey: string; readonly fingerprint: string } | undefined;
    if (clientPublicKey) {
      try {
        const hostPrivateKey = verified.e2eePrivateKey;
        const hostPublicKey = verified.e2eePublicKey;
        const pair =
          hostPrivateKey && hostPublicKey
            ? { privateKey: hostPrivateKey, publicKeyB64: hostPublicKey }
            : await generateE2eeKeyPair();
        const derived = await deriveE2eeSessionKey({
          privateKey: pair.privateKey,
          peerPublicKeyB64: clientPublicKey,
          salt: code.trim(),
        });
        await ctx.deviceAuth.setDeviceE2eeKey(device.id, derived.rawKeyB64, derived.fingerprint);
        e2eeResp = {
          hostPublicKey: pair.publicKeyB64,
          fingerprint: derived.fingerprint,
        };
      } catch {
        // 降级为普通 TLS 传输
      }
    }
    const secure = isSecureRequest(req) ? '; Secure' : '';
    const cookie = `${REMOTE_COOKIE_NAME}=${encodeURIComponent(cookieValue)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${REMOTE_SESSION_MAX_AGE_SEC}${secure}`;
    ctx.onStateChange();
    sendJson(
      res,
      200,
      {
        ok: true,
        device: { id: device.id, name: device.name, scope: device.scope },
        vapidPublicKey: ctx.pushService.getVapidPublicKey(),
        routes: ctx.getRoutes(),
        ...(e2eeResp ? { e2ee: e2eeResp } : {}),
      },
      { 'Set-Cookie': cookie },
    );
    return;
  }

  if (method === 'POST' && pathname === '/api/auth/handoff') {
    const cookies = parseCookieHeader(req.headers.cookie);
    const device = ctx.deviceAuth.verifyCookie(cookies[REMOTE_COOKIE_NAME]);
    if (!device) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return;
    }
    const ticket = ctx.handoffs.issue(device.id);
    sendJson(res, 200, { ok: true, token: ticket.token, expiresAt: ticket.expiresAt });
    return;
  }

  if (method === 'POST' && pathname === '/api/auth/handoff/redeem') {
    let body: Record<string, unknown> | undefined;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 413, { ok: false, error: 'Payload too large' });
      return;
    }
    const token = typeof body?.token === 'string' ? body.token : '';
    const redeemed = ctx.handoffs.redeem(token);
    if (!redeemed.ok) {
      sendJson(res, 401, { ok: false, reason: 'expired' });
      return;
    }
    const issued = await ctx.deviceAuth.issueAdditionalCookie(redeemed.deviceId);
    if (!issued) {
      sendJson(res, 401, { ok: false, reason: 'revoked' });
      return;
    }
    const secure = isSecureRequest(req) ? '; Secure' : '';
    const cookie = `${REMOTE_COOKIE_NAME}=${encodeURIComponent(issued.cookieValue)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${REMOTE_SESSION_MAX_AGE_SEC}${secure}`;
    ctx.onStateChange();
    sendJson(
      res,
      200,
      {
        ok: true,
        device: { id: issued.device.id, name: issued.device.name, scope: issued.device.scope },
        vapidPublicKey: ctx.pushService.getVapidPublicKey(),
        routes: ctx.getRoutes(),
      },
      { 'Set-Cookie': cookie },
    );
    return;
  }

  if (method === 'POST' && pathname === '/api/logout') {
    const cookies = parseCookieHeader(req.headers.cookie);
    const device = ctx.deviceAuth.verifyCookie(cookies[REMOTE_COOKIE_NAME]);
    if (device) {
      await ctx.revokeDevice(device.id);
    }
    const secure = isSecureRequest(req) ? '; Secure' : '';
    sendJson(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': `${REMOTE_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}` },
    );
    return;
  }

  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405);
    res.end();
    return;
  }

  if (pathname === '/' || pathname === '/pair' || pathname === '/index.html') {
    const html = renderMobileHtml(ctx.hostKind, ctx.locale());
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(method === 'HEAD' ? undefined : html);
    return;
  }

  await serveStaticAsset(pathname, method === 'HEAD', res, ctx.webviewDistRoot);
}
