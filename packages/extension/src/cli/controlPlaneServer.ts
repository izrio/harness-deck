/**
 * Agent-Native `halo` CLI 本地控制面 HTTP 服务（F2）。
 *
 * 仅监听本机回环地址（默认 `127.0.0.1:0` 临时端口），
 * 通过原子写入权限 `0o600` 的发现文件（默认 `~/.halo/runtime.json`）向 `halo` CLI 暴露地址与随机 Bearer Token。
 *
 * 鉴权规则：
 * - 所有 `/v1/*` 接口必须携带匹配的 `Authorization: Bearer <token>`（常数时间 `timingSafeEqual` 比较）。
 * - 例外：`POST /v1/webhooks/:ruleId` 额外允许携带 HMAC / Webhook 签名头的本地请求进入处理器验签。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface RuntimeDiscovery {
  readonly pid: number;
  readonly url: string;
  readonly token: string;
  readonly workspacePath?: string;
  readonly hostKind: string;
  readonly startedAt: number;
}

export interface CreateWorktreeInput {
  readonly branch?: string;
  readonly issue?: string;
  readonly pr?: string;
  readonly path?: string;
}

export interface RemoveWorktreeInput {
  readonly path: string;
  readonly force?: boolean;
}

export interface CreateSessionInput {
  readonly backendId?: string;
  readonly projectPath?: string;
  readonly prompt?: string;
}

export interface SendSessionMessageInput {
  readonly text: string;
}

export interface SendTerminalInput {
  readonly data: string;
  readonly appendNewline?: boolean;
}

export interface OpenBrowserInput {
  readonly url: string;
  readonly tabId?: string;
  readonly target?: 'embedded' | 'chrome';
}

export interface ScreenshotBrowserInput {
  readonly tabId?: string;
  readonly outputPath?: string;
  readonly target?: 'embedded' | 'chrome';
}

export interface WebhookDispatchInput {
  readonly body: unknown;
  readonly rawBody: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly authenticatedByBearer: boolean;
}

export interface WebhookDispatchResult {
  readonly ok?: boolean;
  readonly statusCode?: number;
  readonly accepted?: boolean;
  readonly triggeredRules?: readonly string[];
  readonly error?: string;
  readonly [key: string]: unknown;
}

export interface GitHookInput {
  readonly hookEvent: 'post-commit' | 'post-checkout' | 'pre-push' | 'post-merge';
  readonly repoPath?: string;
  readonly branch?: string;
  readonly summary?: string;
}

export interface ControlPlaneHandlers {
  readonly getStatus: () => unknown;
  readonly listWorktrees: () => unknown;
  readonly createWorktree: (input: CreateWorktreeInput) => unknown;
  readonly removeWorktree: (input: RemoveWorktreeInput) => unknown;
  readonly listSessions: () => unknown;
  readonly createSession: (input: CreateSessionInput) => unknown;
  readonly sendSessionMessage: (sessionId: string, input: SendSessionMessageInput) => unknown;
  readonly listTerminals: () => unknown;
  readonly sendTerminalInput: (terminalId: string, input: SendTerminalInput) => unknown;
  readonly openBrowser: (input: OpenBrowserInput) => unknown;
  readonly screenshotBrowser: (input: ScreenshotBrowserInput) => unknown;
  readonly dispatchWebhook: (ruleId: string, input: WebhookDispatchInput) => Promise<WebhookDispatchResult> | WebhookDispatchResult;
  readonly dispatchGitHook?: (input: GitHookInput) => unknown;
  readonly getChromeRelayStatus?: () => unknown;
}

export interface ControlPlaneServerOptions {
  readonly discoveryFile?: string;
  readonly token?: string;
  readonly workspacePath?: string;
  readonly hostKind?: string;
  readonly bindHost?: string;
  readonly port?: number;
  readonly skipDiscovery?: boolean;
  readonly log?: (line: string) => void;
}

export class ControlPlaneError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'ControlPlaneError';
    this.statusCode = statusCode;
  }
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const WEBHOOK_SIGNATURE_HEADERS = ['x-hub-signature-256', 'x-halo-webhook-secret', 'x-gitlab-token'] as const;

export function defaultDiscoveryFilePath(homeDir: string = homedir()): string {
  return join(homeDir, '.halo', 'runtime.json');
}

function safeTokenEqual(provided: string, expected: string): boolean {
  const hashA = createHash('sha256').update(provided, 'utf8').digest();
  const hashB = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

function extractBearerToken(headers: IncomingHttpHeaders): string | undefined {
  const auth = headers.authorization;
  if (typeof auth !== 'string') return undefined;
  const match = /^Bearer\s+(\S+)$/iu.exec(auth.trim());
  return match?.[1];
}

function hasWebhookAuthHeader(headers: IncomingHttpHeaders): boolean {
  for (const name of WEBHOOK_SIGNATURE_HEADERS) {
    const val = headers[name];
    if (typeof val === 'string' && val.trim().length > 0) return true;
  }
  return false;
}

function flattenHeaders(headers: IncomingHttpHeaders): Record<string, string | undefined> {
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

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new ControlPlaneError(413, 'Request body too large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(req)).trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ControlPlaneError(400, 'Invalid JSON body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ControlPlaneError(400, 'JSON body must be an object');
  }
  return parsed as Record<string, unknown>;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new ControlPlaneError(400, 'Invalid URL path encoding');
  }
}

async function writeDiscoveryAtomic(filePath: string, discovery: RuntimeDiscovery): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const content = `${JSON.stringify(discovery, null, 2)}\n`;
  try {
    await writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 });
    await chmod(tempPath, 0o600).catch(() => undefined);
    await rename(tempPath, filePath);
    await chmod(filePath, 0o600).catch(() => undefined);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** 读取本地控制面发现文件（默认 `~/.halo/runtime.json`），文件不存在或格式非法时返回 `undefined`。 */
export async function readRuntimeDiscovery(
  discoveryFile: string = defaultDiscoveryFilePath(),
): Promise<RuntimeDiscovery | undefined> {
  let raw: string;
  try {
    raw = await readFile(discoveryFile, 'utf8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  const pid = typeof obj.pid === 'number' && Number.isInteger(obj.pid) && obj.pid > 0 ? obj.pid : undefined;
  const url = typeof obj.url === 'string' && /^https?:\/\//iu.test(obj.url.trim()) ? obj.url.trim() : undefined;
  const token = typeof obj.token === 'string' && obj.token.trim().length > 0 ? obj.token.trim() : undefined;
  const hostKind = typeof obj.hostKind === 'string' && obj.hostKind.trim().length > 0 ? obj.hostKind.trim() : undefined;
  const startedAt = typeof obj.startedAt === 'number' && Number.isFinite(obj.startedAt) ? obj.startedAt : undefined;
  if (!pid || !url || !token || !hostKind || startedAt === undefined) return undefined;
  const workspacePath = typeof obj.workspacePath === 'string' && obj.workspacePath.length > 0 ? obj.workspacePath : undefined;
  return {
    pid,
    url,
    token,
    ...(workspacePath ? { workspacePath } : {}),
    hostKind,
    startedAt,
  };
}

export class ControlPlaneServer {
  private readonly handlers: ControlPlaneHandlers;
  private readonly discoveryFile: string;
  private readonly token: string;
  private readonly workspacePath?: string;
  private readonly hostKind: string;
  private readonly bindHost: string;
  private readonly requestedPort: number;
  private readonly skipDiscovery: boolean;
  private readonly log: (line: string) => void;
  private server: Server | undefined;
  private discovery: RuntimeDiscovery | undefined;
  private disposed = false;

  constructor(handlers: ControlPlaneHandlers, options: ControlPlaneServerOptions = {}) {
    this.handlers = handlers;
    this.discoveryFile = options.discoveryFile ?? defaultDiscoveryFilePath();
    this.token = options.token?.trim() || randomBytes(32).toString('hex');
    this.workspacePath = options.workspacePath;
    this.hostKind = options.hostKind ?? 'host';
    this.bindHost = options.bindHost ?? '127.0.0.1';
    this.requestedPort = options.port ?? 0;
    this.skipDiscovery = options.skipDiscovery ?? false;
    this.log = options.log ?? (() => undefined);
  }

  getDiscovery(): RuntimeDiscovery | undefined {
    return this.discovery;
  }

  async start(): Promise<RuntimeDiscovery> {
    if (this.discovery) return this.discovery;
    if (this.disposed) {
      throw new Error('ControlPlaneServer has already been disposed');
    }

    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, this.bindHost, () => {
        server.off('error', reject);
        resolve();
      });
    });

    if (this.disposed) {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new Error('ControlPlaneServer has already been disposed');
    }

    const address = server.address();
    if (!address || typeof address === 'string') {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new Error('Failed to bind control plane TCP port');
    }

    const clientHost =
      this.bindHost === '0.0.0.0' || this.bindHost === '::' ? '127.0.0.1' : this.bindHost;
    const urlHost = clientHost.includes(':') ? `[${clientHost}]` : clientHost;
    const discovery: RuntimeDiscovery = {
      pid: process.pid,
      url: `http://${urlHost}:${address.port}`,
      token: this.token,
      ...(this.workspacePath ? { workspacePath: this.workspacePath } : {}),
      hostKind: this.hostKind,
      startedAt: Date.now(),
    };

    this.server = server;
    this.discovery = discovery;

    if (!this.skipDiscovery) {
      try {
        await writeDiscoveryAtomic(this.discoveryFile, discovery);
      } catch (err) {
        this.log(`failed to write control plane discovery file: ${String(err)}`);
        await this.dispose();
        throw err;
      }
    }

    return discovery;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    const srv = this.server;
    this.server = undefined;
    if (srv) {
      if (typeof srv.closeAllConnections === 'function') {
        srv.closeAllConnections();
      }
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }

    if (!this.skipDiscovery) {
      try {
        const existing = await readRuntimeDiscovery(this.discoveryFile);
        if (existing && existing.pid === process.pid) {
          await rm(this.discoveryFile, { force: true });
        }
      } catch {
        // 清理失败不阻塞宿主退出
      }
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = parsedUrl.pathname;

      if (!pathname.startsWith('/v1/')) {
        sendJson(res, 404, { ok: false, error: `Not found: ${pathname}` });
        return;
      }

      const bearer = extractBearerToken(req.headers);
      const bearerValid = bearer !== undefined && safeTokenEqual(bearer, this.token);

      // 1. Webhook route: allows Bearer token OR HMAC/webhook signature header
      const webhookMatch = /^\/v1\/webhooks\/([^/]+)$/u.exec(pathname);
      if (webhookMatch) {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: `Method not allowed: ${method}` });
          return;
        }
        if (!bearerValid && !hasWebhookAuthHeader(req.headers)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized: bearer token or webhook signature required' });
          return;
        }
        const ruleId = safeDecodeSegment(webhookMatch[1]!);
        const rawBody = await readRawBody(req);
        let parsedBody: unknown = {};
        if (rawBody.trim().length > 0) {
          try {
            parsedBody = JSON.parse(rawBody);
          } catch {
            parsedBody = { raw: rawBody };
          }
        }
        const result = await this.handlers.dispatchWebhook(ruleId, {
          body: parsedBody,
          rawBody,
          headers: flattenHeaders(req.headers),
          authenticatedByBearer: bearerValid,
        });
        const ok = result.ok ?? (result.statusCode ? result.statusCode < 400 : true);
        const statusCode = result.statusCode ?? (ok ? 200 : 400);
        if (!ok) {
          sendJson(res, statusCode, { ok: false, error: result.error ?? 'Webhook rejected', data: result });
          return;
        }
        sendJson(res, statusCode, { ok: true, data: result });
        return;
      }

      // 2. All other /v1/* routes strictly require valid Bearer token
      if (!bearerValid) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }

      if (pathname === '/v1/status') {
        if (method !== 'GET') return sendJson(res, 405, { ok: false, error: `Method not allowed: ${method}` });
        const rawStatus = await this.handlers.getStatus();
        let data: unknown = rawStatus;
        if (
          this.handlers.getChromeRelayStatus &&
          rawStatus &&
          typeof rawStatus === 'object' &&
          !Array.isArray(rawStatus) &&
          !('chromeRelay' in rawStatus)
        ) {
          const chromeRelay = await this.handlers.getChromeRelayStatus();
          if (chromeRelay !== undefined) {
            data = { ...(rawStatus as Record<string, unknown>), chromeRelay };
          }
        }
        sendJson(res, 200, { ok: true, data });
        return;
      }

      if (pathname === '/v1/worktrees') {
        if (method === 'GET') {
          const data = await this.handlers.listWorktrees();
          sendJson(res, 200, { ok: true, data });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const input: CreateWorktreeInput = {
            ...(asOptionalString(body.branch) ? { branch: asOptionalString(body.branch) } : {}),
            ...(asOptionalString(body.issue) ? { issue: asOptionalString(body.issue) } : {}),
            ...(asOptionalString(body.pr) ? { pr: asOptionalString(body.pr) } : {}),
            ...(asOptionalString(body.path) ? { path: asOptionalString(body.path) } : {}),
          };
          const data = await this.handlers.createWorktree(input);
          sendJson(res, 200, { ok: true, data });
          return;
        }
        if (method === 'DELETE') {
          const body = await readJsonBody(req);
          const wtPath = asOptionalString(body.path) ?? asOptionalString(parsedUrl.searchParams.get('path'));
          if (!wtPath) {
            throw new ControlPlaneError(400, 'Missing required field: path');
          }
          const forceQuery = parsedUrl.searchParams.get('force');
          const force =
            asOptionalBoolean(body.force) ?? (forceQuery === 'true' || forceQuery === '1' ? true : undefined);
          const data = await this.handlers.removeWorktree({
            path: wtPath,
            ...(force !== undefined ? { force } : {}),
          });
          sendJson(res, 200, { ok: true, data });
          return;
        }
        sendJson(res, 405, { ok: false, error: `Method not allowed: ${method}` });
        return;
      }

      if (pathname === '/v1/sessions') {
        if (method === 'GET') {
          const data = await this.handlers.listSessions();
          sendJson(res, 200, { ok: true, data });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const input: CreateSessionInput = {
            ...(asOptionalString(body.backendId) ? { backendId: asOptionalString(body.backendId) } : {}),
            ...(asOptionalString(body.projectPath) ? { projectPath: asOptionalString(body.projectPath) } : {}),
            ...(typeof body.prompt === 'string' && body.prompt.length > 0 ? { prompt: body.prompt } : {}),
          };
          const data = await this.handlers.createSession(input);
          sendJson(res, 200, { ok: true, data });
          return;
        }
        sendJson(res, 405, { ok: false, error: `Method not allowed: ${method}` });
        return;
      }

      const sessionSendMatch = /^\/v1\/sessions\/([^/]+)\/send$/u.exec(pathname);
      if (sessionSendMatch) {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: `Method not allowed: ${method}` });
        const sessionId = safeDecodeSegment(sessionSendMatch[1]!);
        const body = await readJsonBody(req);
        if (typeof body.text !== 'string' || body.text.length === 0) {
          throw new ControlPlaneError(400, 'Missing required field: text');
        }
        const data = await this.handlers.sendSessionMessage(sessionId, { text: body.text });
        sendJson(res, 200, { ok: true, data });
        return;
      }

      if (pathname === '/v1/terminals') {
        if (method !== 'GET') return sendJson(res, 405, { ok: false, error: `Method not allowed: ${method}` });
        const data = await this.handlers.listTerminals();
        sendJson(res, 200, { ok: true, data });
        return;
      }

      const terminalSendMatch = /^\/v1\/terminals\/([^/]+)\/send$/u.exec(pathname);
      if (terminalSendMatch) {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: `Method not allowed: ${method}` });
        const terminalId = safeDecodeSegment(terminalSendMatch[1]!);
        const body = await readJsonBody(req);
        if (typeof body.data !== 'string') {
          throw new ControlPlaneError(400, 'Missing required field: data');
        }
        const appendNewline = asOptionalBoolean(body.appendNewline);
        const data = await this.handlers.sendTerminalInput(terminalId, {
          data: body.data,
          ...(appendNewline !== undefined ? { appendNewline } : {}),
        });
        sendJson(res, 200, { ok: true, data });
        return;
      }

      if (pathname === '/v1/browser/status') {
        if (method !== 'GET') return sendJson(res, 405, { ok: false, error: `Method not allowed: ${method}` });
        const chromeRelay = this.handlers.getChromeRelayStatus
          ? await this.handlers.getChromeRelayStatus()
          : undefined;
        let fallbackRelay: unknown = undefined;
        if (chromeRelay === undefined) {
          const status = await this.handlers.getStatus();
          if (status && typeof status === 'object' && !Array.isArray(status) && 'chromeRelay' in status) {
            fallbackRelay = (status as Record<string, unknown>).chromeRelay;
          }
        }
        const resolvedRelay = chromeRelay !== undefined ? chromeRelay : fallbackRelay;
        sendJson(res, 200, {
          ok: true,
          data: {
            ...(resolvedRelay !== undefined ? { chromeRelay: resolvedRelay } : {}),
          },
        });
        return;
      }

      if (pathname === '/v1/browser/open') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: `Method not allowed: ${method}` });
        const body = await readJsonBody(req);
        const url = asOptionalString(body.url);
        if (!url) {
          throw new ControlPlaneError(400, 'Missing required field: url');
        }
        const tabId = asOptionalString(body.tabId);
        const target = body.target === 'chrome' ? 'chrome' : body.target === 'embedded' ? 'embedded' : undefined;
        const data = await this.handlers.openBrowser({
          url,
          ...(tabId ? { tabId } : {}),
          ...(target ? { target } : {}),
        });
        sendJson(res, 200, { ok: true, data });
        return;
      }

      if (pathname === '/v1/hooks/git') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: `Method not allowed: ${method}` });
        if (!this.handlers.dispatchGitHook) {
          sendJson(res, 404, { ok: false, error: 'Git hook handler not configured' });
          return;
        }
        const body = await readJsonBody(req);
        const hookEvent = asOptionalString(body.hookEvent);
        if (
          hookEvent !== 'post-commit' &&
          hookEvent !== 'post-checkout' &&
          hookEvent !== 'pre-push' &&
          hookEvent !== 'post-merge'
        ) {
          throw new ControlPlaneError(
            400,
            'Invalid or missing hookEvent (expected post-commit | post-checkout | pre-push | post-merge)',
          );
        }
        const repoPath = asOptionalString(body.repoPath);
        const branch = asOptionalString(body.branch);
        const summary = asOptionalString(body.summary);
        const data = await this.handlers.dispatchGitHook({
          hookEvent,
          ...(repoPath ? { repoPath } : {}),
          ...(branch ? { branch } : {}),
          ...(summary ? { summary } : {}),
        });
        sendJson(res, 200, { ok: true, data });
        return;
      }

      if (pathname === '/v1/browser/screenshot') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: `Method not allowed: ${method}` });
        const body = await readJsonBody(req);
        const tabId = asOptionalString(body.tabId);
        const outputPath = asOptionalString(body.outputPath);
        const target = body.target === 'chrome' ? 'chrome' : body.target === 'embedded' ? 'embedded' : undefined;
        const data = await this.handlers.screenshotBrowser({
          ...(tabId ? { tabId } : {}),
          ...(outputPath ? { outputPath } : {}),
          ...(target ? { target } : {}),
        });
        sendJson(res, 200, { ok: true, data });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${pathname}` });
    } catch (err) {
      if (err instanceof ControlPlaneError) {
        sendJson(res, err.statusCode, { ok: false, error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.log(`control plane request error: ${message}`);
      sendJson(res, 500, { ok: false, error: message });
    }
  }
}
