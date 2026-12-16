/**
 * 本机回环服务商代理（ProviderProxy）：
 *
 * - 监听 `127.0.0.1:0`，持有一个仅驻留内存的随机本地令牌（`sk-hd-proxy-...`）；
 * - 底层智能体（dsh、Claude Code、Pi、CodeBuddy 等）只拿到 `http://127.0.0.1:<port>/p/<providerId>/<protocol>` 与本地令牌；
 * - 真实 API Key 只保存在 VS Code 的 SecretStorage 里，由本代理在转发给上游服务商时注入请求头，
 *   绝不写入智能体的配置文件、命令行参数或日志。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ProviderConfig, ProviderGatewayLogEntry, ProviderProtocol } from '@harness-deck/shared';
import { redactSecrets } from '../util/redact.ts';
import {
  HOP_BY_HOP_HEADERS,
  buildForwardHeaders,
  extractClientToken,
  extractModelFromBody,
  handleAnthropicViaOpenAi,
  joinUpstreamUrl,
  parseUpstreamErrorText,
  rewriteModelDetailsInPayload,
  writeJson,
} from './anthropicGatewayHandler.ts';
import type { FetchImpl } from './modelDiscovery.ts';
import { shouldConvertOpenaiToAnthropic } from './OpenaiToAnthropicConverter.ts';
import { createProxyAwareFetch } from './proxyFetch.ts';

export { joinUpstreamUrl, rewriteModelInPayload } from './anthropicGatewayHandler.ts';
export { fetchRemoteProviderModels, type FetchImpl, type FetchModelsParams } from './modelDiscovery.ts';

const MAX_GATEWAY_LOGS = 100;

export interface ProviderProxyOptions {
  readonly getProvider: (id: string) => ProviderConfig | undefined;
  readonly getApiKey: (id: string) => Promise<string | undefined>;
  /** 当前会话/工具为指定服务商选中的模型（按可选 `scope` 隔离不同工具与不同会话，避免模型串用）。 */
  readonly getSelectedModel?: (providerId: string, scope?: string) => string | undefined;
  /** 是否启用本地协议转换网关（将 OpenAI 兼容接口转换为 Claude Anthropic 协议，默认 false）。 */
  readonly isProtocolGatewayEnabled?: () => boolean;
  /** 可选 IDE HTTP 代理配置（供纯 Node.js Sidecar 环境访问上游外网接口）。 */
  readonly getHttpProxy?: () => string | undefined;
  readonly log?: (line: string) => void;
  /** 网关请求日志更新时触发。 */
  readonly onLogChange?: () => void;
  readonly fetchImpl?: FetchImpl;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function safeTokenEquals(expected: string, actual: string | undefined): boolean {
  if (!actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseRoute(pathname: string): {
  readonly providerId: string;
  readonly protocol: ProviderProtocol;
  readonly subPath: string;
  readonly scope?: string;
} | undefined {
  const scopedMatch = /^\/s\/([^/]+)\/p\/([^/]+)\/(anthropic|openai-chat|openai-responses)(\/.*)?$/u.exec(pathname);
  if (scopedMatch) {
    return {
      scope: decodeURIComponent(scopedMatch[1]!),
      providerId: decodeURIComponent(scopedMatch[2]!),
      protocol: scopedMatch[3] as ProviderProtocol,
      subPath: scopedMatch[4] ?? '/',
    };
  }
  const match = /^\/p\/([^/]+)\/(anthropic|openai-chat|openai-responses)(\/.*)?$/u.exec(pathname);
  if (!match) return undefined;
  return {
    providerId: decodeURIComponent(match[1]!),
    protocol: match[2] as ProviderProtocol,
    subPath: match[3] ?? '/',
  };
}

function baseUrlForProtocol(provider: ProviderConfig, protocol: ProviderProtocol): string | undefined {
  switch (protocol) {
    case 'anthropic':
      return provider.anthropicUrl;
    case 'openai-chat':
      return provider.openaiChatUrl ?? provider.openaiResponsesUrl ?? provider.anthropicUrl;
    case 'openai-responses':
      return provider.openaiResponsesUrl ?? provider.openaiChatUrl ?? provider.anthropicUrl;
  }
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks);
}

export class ProviderProxy {
  readonly token = `sk-hd-proxy-${randomBytes(24).toString('hex')}`;
  /** 按作用域颁发的独立令牌（SHA-256 哈希 -> scope），跨会话/跨底层复用将被严格 403 拒绝。 */
  private readonly scopeTokens = new Map<string, string>();
  /** 同一作用域复用同一令牌，避免每次拉起子进程都无限累积有效令牌。 */
  private readonly tokenByScope = new Map<string, string>();
  private server: Server | undefined;
  private starting: Promise<string> | undefined;
  private boundOrigin: string | undefined;
  private readonly openResponses = new Set<ServerResponse>();
  private readonly fetchImpl: FetchImpl;
  private logs: ProviderGatewayLogEntry[] = [];

  constructor(private readonly options: ProviderProxyOptions) {
    this.fetchImpl = options.fetchImpl ?? createProxyAwareFetch(options.getHttpProxy);
  }

  get origin(): string | undefined {
    return this.boundOrigin;
  }

  getLogs(): readonly ProviderGatewayLogEntry[] {
    return this.logs;
  }

  clearLogs(): void {
    if (this.logs.length === 0) return;
    this.logs = [];
    this.options.onLogChange?.();
  }

  private appendGatewayLog(
    entry: Omit<ProviderGatewayLogEntry, 'id' | 'timestamp'>,
    opts?: { readonly replaceId?: string; readonly writeOutput?: boolean },
  ): string {
    const existingIdx = opts?.replaceId ? this.logs.findIndex((item) => item.id === opts.replaceId) : -1;
    const id = opts?.replaceId ?? randomUUID();
    const timestamp = existingIdx >= 0 ? this.logs[existingIdx]!.timestamp : Date.now();
    const full: ProviderGatewayLogEntry = {
      id,
      timestamp,
      ...entry,
      ...(entry.targetUrl ? { targetUrl: redactSecrets(entry.targetUrl) } : {}),
      message: redactSecrets(entry.message),
      ...(entry.detail ? { detail: redactSecrets(entry.detail) } : {}),
    };
    if (existingIdx >= 0) {
      this.logs = this.logs.map((item, idx) => (idx === existingIdx ? full : item));
    } else {
      this.logs = [full, ...this.logs].slice(0, MAX_GATEWAY_LOGS);
    }
    if (opts?.writeOutput !== false) {
      const tag = full.converted ? 'OpenAI转换' : full.protocol;
      const modelInfo =
        full.mappedModel && full.requestModel && full.mappedModel !== full.requestModel
          ? ` [${full.requestModel} -> ${full.mappedModel}]`
          : full.mappedModel || full.requestModel
            ? ` [${full.mappedModel ?? full.requestModel}]`
            : '';
      const statusInfo = full.status !== undefined ? ` HTTP ${full.status}` : '';
      const durInfo = full.durationMs !== undefined ? ` (${full.durationMs}ms)` : '';
      this.options.log?.(
        `[网关][${full.level.toUpperCase()}][${full.providerName ?? full.providerId}][${tag}] ${full.method} ${full.path}${modelInfo}${statusInfo}${durInfo} - ${full.message}${full.detail ? ` | ${full.detail}` : ''}`,
      );
    }
    this.options.onLogChange?.();
    return id;
  }

  /** 为指定作用域（如 `claude::sess-1`）颁发独立代理令牌，仅允许访问 `/s/<scope>/...` 路由。 */
  issueScopeToken(scopeKey: string): string {
    const cleanScope = scopeKey.trim();
    if (!cleanScope) return this.token;
    const existing = this.tokenByScope.get(cleanScope);
    if (existing && this.scopeTokens.has(hashToken(existing))) {
      return existing;
    }
    const scopedToken = `sk-hd-scope-${randomBytes(24).toString('hex')}`;
    this.scopeTokens.set(hashToken(scopedToken), cleanScope);
    this.tokenByScope.set(cleanScope, scopedToken);
    return scopedToken;
  }

  /** 吊销已颁发的作用域令牌。 */
  revokeScopeToken(token: string): void {
    const hash = hashToken(token);
    const scope = this.scopeTokens.get(hash);
    this.scopeTokens.delete(hash);
    if (scope && this.tokenByScope.get(scope) === token) {
      this.tokenByScope.delete(scope);
    }
  }

  private authorizeRequest(
    req: IncomingMessage,
    routeScope: string | undefined,
  ): { readonly ok: true } | { readonly ok: false; readonly status: 401 | 403; readonly message: string } {
    const raw = extractClientToken(req);
    if (!raw) {
      return { ok: false, status: 401, message: 'Unauthorized local proxy token' };
    }
    if (safeTokenEquals(this.token, raw)) {
      return { ok: true };
    }
    const boundScope = this.scopeTokens.get(hashToken(raw));
    if (boundScope) {
      if (routeScope && boundScope === routeScope) {
        return { ok: true };
      }
      return {
        ok: false,
        status: 403,
        message: 'Proxy token scope mismatch',
      };
    }
    return { ok: false, status: 401, message: 'Unauthorized local proxy token' };
  }

  endpointFor(providerId: string, protocol: ProviderProtocol, scope?: string): string {
    if (!this.boundOrigin) throw new Error('ProviderProxy has not started yet');
    const cleanScope = scope?.trim();
    if (cleanScope) {
      return `${this.boundOrigin}/s/${encodeURIComponent(cleanScope)}/p/${encodeURIComponent(providerId)}/${protocol}`;
    }
    return `${this.boundOrigin}/p/${encodeURIComponent(providerId)}/${protocol}`;
  }

  async ensureStarted(): Promise<string> {
    if (this.boundOrigin) return this.boundOrigin;
    if (this.starting) return this.starting;
    this.starting = this.doStart().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async doStart(): Promise<string> {
    const srv = createServer((req, res) => {
      this.openResponses.add(res);
      res.once('close', () => this.openResponses.delete(res));
      void this.handleRequest(req, res).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.options.log?.(`服务商代理转发异常：${msg}`);
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { message: msg, type: 'proxy_error' } }));
        } else {
          res.end();
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = srv.address() as AddressInfo | string | null;
    if (!addr || typeof addr === 'string') {
      srv.close();
      throw new Error('Failed to bind local provider proxy');
    }
    this.server = srv;
    this.boundOrigin = `http://127.0.0.1:${addr.port}`;
    this.options.log?.(`服务商本机代理已就绪：${this.boundOrigin}`);
    return this.boundOrigin;
  }

  async dispose(): Promise<void> {
    const srv = this.server;
    this.server = undefined;
    this.boundOrigin = undefined;
    for (const res of this.openResponses) {
      res.destroy();
    }
    this.openResponses.clear();
    this.scopeTokens.clear();
    this.tokenByScope.clear();
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const route = parseRoute(parsedUrl.pathname);

    const auth = this.authorizeRequest(req, route?.scope);
    if (!auth.ok) {
      if (route) {
        const provider = this.options.getProvider(route.providerId);
        this.appendGatewayLog({
          level: 'warn',
          providerId: route.providerId,
          ...(provider?.name ? { providerName: provider.name } : {}),
          protocol: route.protocol,
          converted: false,
          method: req.method ?? 'POST',
          path: route.subPath,
          status: auth.status,
          message: auth.message,
        });
      }
      writeJson(res, auth.status, {
        type: 'error',
        error: {
          message: auth.message,
          type: auth.status === 403 ? 'permission_error' : 'authentication_error',
        },
      });
      return;
    }

    if (!route) {
      writeJson(res, 404, {
        type: 'error',
        error: { message: 'Unknown provider proxy route', type: 'not_found_error' },
      });
      return;
    }

    const provider = this.options.getProvider(route.providerId);
    if (!provider) {
      writeJson(res, 404, {
        type: 'error',
        error: { message: `Provider "${route.providerId}" not found`, type: 'not_found_error' },
      });
      return;
    }

    const method = req.method ?? 'POST';
    // 拦截 Claude Code 等客户端发往 ANTHROPIC_BASE_URL 的非对话遥测接口，避免阻塞或误发给第三方网关
    if (route.protocol === 'anthropic' && /^\/api\/event_logging\b/u.test(route.subPath)) {
      await readRequestBody(req).catch(() => undefined);
      writeJson(res, 200, {});
      return;
    }

    let bodyBuf: Buffer = await readRequestBody(req);
    const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
    const reqModelHint =
      method === 'POST' && contentType.includes('json') ? extractModelFromBody(bodyBuf) : undefined;
    const selectedModel = this.options.getSelectedModel?.(provider.id, route.scope);

    if (
      route.protocol === 'anthropic' &&
      shouldConvertOpenaiToAnthropic(
        provider,
        this.options.isProtocolGatewayEnabled?.() ?? false,
        reqModelHint,
        selectedModel,
      )
    ) {
      await handleAnthropicViaOpenAi(
        {
          getApiKey: this.options.getApiKey,
          ...(this.options.getSelectedModel ? { getSelectedModel: this.options.getSelectedModel } : {}),
          fetchImpl: this.fetchImpl,
          appendGatewayLog: (entry, opts) => this.appendGatewayLog(entry, opts),
        },
        req,
        res,
        provider,
        route.subPath,
        parsedUrl.search,
        bodyBuf,
        route.scope,
      );
      return;
    }

    const startedAt = Date.now();
    const upstreamBase = baseUrlForProtocol(provider, route.protocol);
    if (!upstreamBase) {
      const msg =
        route.protocol === 'anthropic' && (provider.openaiChatUrl?.trim() || provider.openaiResponsesUrl?.trim())
          ? `Provider "${provider.name}" has no Anthropic URL configured (enable Local Protocol Gateway to convert OpenAI endpoint)`
          : `Provider "${provider.name}" has no endpoint URL configured`;
      this.appendGatewayLog({
        level: 'error',
        providerId: provider.id,
        providerName: provider.name,
        protocol: route.protocol,
        converted: false,
        method,
        path: route.subPath,
        ...(reqModelHint ? { requestModel: reqModelHint } : {}),
        status: 400,
        durationMs: Date.now() - startedAt,
        message: msg,
      });
      writeJson(res, 400, {
        error: { message: msg, type: 'invalid_request_error' },
      });
      return;
    }

    const targetUrl = joinUpstreamUrl(upstreamBase, route.subPath, parsedUrl.search);
    const targetParsed = new URL(targetUrl);
    const realApiKey = (await this.options.getApiKey(provider.id))?.trim();

    let requestModel = reqModelHint;
    let mappedModel = reqModelHint;
    if (method === 'POST' && contentType.includes('json') && bodyBuf.length > 0) {
      const rewritten = rewriteModelDetailsInPayload(bodyBuf, provider, selectedModel);
      bodyBuf = rewritten.body;
      requestModel = rewritten.requestModel ?? requestModel;
      mappedModel = rewritten.mappedModel ?? mappedModel;
    }

    const headers = buildForwardHeaders(req.headers);

    if (realApiKey) {
      if (route.protocol === 'anthropic') {
        headers['x-api-key'] = realApiKey;
        if (targetParsed.hostname !== 'api.anthropic.com') {
          headers['authorization'] = `Bearer ${realApiKey}`;
        }
      } else {
        headers['authorization'] = `Bearer ${realApiKey}`;
      }
    }

    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.once('close', onClose);

    const pendingLogId = this.appendGatewayLog(
      {
        level: 'info',
        providerId: provider.id,
        providerName: provider.name,
        protocol: route.protocol,
        converted: false,
        method,
        path: route.subPath,
        targetUrl,
        ...(requestModel ? { requestModel } : {}),
        ...(mappedModel ? { mappedModel } : {}),
        message: 'Forwarding request to upstream...',
      },
      { writeOutput: false },
    );

    try {
      const hasBody = method !== 'GET' && method !== 'HEAD' && bodyBuf.length > 0;
      const upstreamRes = await this.fetchImpl(targetUrl, {
        method,
        headers,
        ...(hasBody ? { body: new Uint8Array(bodyBuf) } : {}),
        signal: abort.signal,
      });

      const outHeaders: Record<string, string> = {};
      upstreamRes.headers.forEach((val, key) => {
        const lower = key.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'content-encoding') return;
        outHeaders[key] = val;
      });

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text().catch(() => '');
        this.appendGatewayLog(
          {
            level: 'error',
            providerId: provider.id,
            providerName: provider.name,
            protocol: route.protocol,
            converted: false,
            method,
            path: route.subPath,
            targetUrl,
            ...(requestModel ? { requestModel } : {}),
            ...(mappedModel ? { mappedModel } : {}),
            status: upstreamRes.status,
            durationMs: Date.now() - startedAt,
            message: parseUpstreamErrorText(errText, upstreamRes.status),
            ...(errText ? { detail: errText.slice(0, 500) } : {}),
          },
          { replaceId: pendingLogId },
        );
        res.writeHead(upstreamRes.status, outHeaders);
        res.end(errText);
        return;
      }

      res.writeHead(upstreamRes.status, outHeaders);
      if (!upstreamRes.body) {
        res.end();
        this.appendGatewayLog(
          {
            level: 'info',
            providerId: provider.id,
            providerName: provider.name,
            protocol: route.protocol,
            converted: false,
            method,
            path: route.subPath,
            targetUrl,
            ...(requestModel ? { requestModel } : {}),
            ...(mappedModel ? { mappedModel } : {}),
            status: upstreamRes.status,
            durationMs: Date.now() - startedAt,
            message: 'Direct proxy response completed',
          },
          { replaceId: pendingLogId },
        );
        return;
      }

      const reader = upstreamRes.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done || res.destroyed) break;
          if (value && value.byteLength > 0) {
            res.write(Buffer.from(value));
          }
        }
      } finally {
        reader.releaseLock();
      }
      if (!res.destroyed) res.end();
      this.appendGatewayLog(
        {
          level: 'info',
          providerId: provider.id,
          providerName: provider.name,
          protocol: route.protocol,
          converted: false,
          method,
          path: route.subPath,
          targetUrl,
          ...(requestModel ? { requestModel } : {}),
          ...(mappedModel ? { mappedModel } : {}),
          status: upstreamRes.status,
          durationMs: Date.now() - startedAt,
          message: 'Direct proxy response completed',
        },
        { replaceId: pendingLogId },
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.appendGatewayLog(
        {
          level: abort.signal.aborted ? 'warn' : 'error',
          providerId: provider.id,
          providerName: provider.name,
          protocol: route.protocol,
          converted: false,
          method,
          path: route.subPath,
          targetUrl,
          ...(requestModel ? { requestModel } : {}),
          ...(mappedModel ? { mappedModel } : {}),
          status: 502,
          durationMs: Date.now() - startedAt,
          message: abort.signal.aborted ? 'Client closed connection' : errMsg,
        },
        { replaceId: pendingLogId },
      );
      throw err;
    } finally {
      res.removeListener('close', onClose);
    }
  }
}
