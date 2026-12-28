/**
 * 事件驱动自动化总线（F6）：
 * - Webhook HMAC-SHA256 验签与派发；
 * - Git Hook 事件派发；
 * - UI「测试事件」即时触发；
 * - 轻量 GitHub / GitLab 轮询（PR 评论与 CI 失败），严格走代理封装与 `timer.unref?.()`；
 * - 按 `ruleId + dedupKey` 做冷却窗口去重，避免重复风暴。
 */
import { spawn } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { AutomationEventSource, ScheduleRule } from '@harness-deck/shared';
import { processEnvWithProxy } from '../backend/host.ts';
import { createProxyAwareFetch, describeFetchError, type FetchLike } from '../providers/proxyFetch.ts';
import { findMatchingEventRules } from './ScheduleEngine.ts';

export const DEFAULT_COOLDOWN_MS = 30_000;
export const DEFAULT_POLL_INTERVAL_MINUTES = 5;
const DEFAULT_POLL_TICK_MS = 60_000;
const MAX_SEEN_EVENT_IDS = 2_000;
const MAX_EVENT_SUMMARY_LEN = 240;
const GH_TIMEOUT_MS = 15_000;

export type GitHookEventName = 'post-commit' | 'post-checkout' | 'pre-push' | 'post-merge';

export interface AutomationTriggerEvent {
  readonly rule: ScheduleRule;
  readonly source: AutomationEventSource;
  readonly eventSummary: string;
  readonly dedupKey: string;
  readonly isTest?: boolean;
  readonly payload?: unknown;
}

export interface WebhookDispatchParams {
  readonly ruleId: string;
  readonly rawBody: string | Buffer;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly getSecret?: (ruleId: string) => Promise<string | undefined>;
  /** 请求已由本地 ControlPlane / 静态服务端 Bearer Token 鉴权通过时可豁免额外 HMAC 签名。 */
  readonly authenticatedByBearer?: boolean;
}

export interface WebhookDispatchResult {
  readonly ok: boolean;
  readonly triggered: boolean;
  readonly statusCode: number;
  readonly reason?: string;
  readonly eventSummary?: string;
}

export interface GitHookDispatchParams {
  readonly hookEvent: GitHookEventName;
  readonly repoPath: string;
  readonly branch?: string;
  readonly summary?: string;
}

export interface GitHookDispatchResult {
  readonly matched: number;
  readonly triggeredRuleIds: readonly string[];
  readonly skippedRuleIds: readonly string[];
}

export interface TestEventDispatchResult {
  readonly ok: boolean;
  readonly triggered: boolean;
  readonly ruleId: string;
  readonly eventSummary?: string;
  readonly reason?: string;
}

export interface PollExternalEventsResult {
  readonly checkedRuleIds: readonly string[];
  readonly triggeredRuleIds: readonly string[];
  readonly errors: readonly { readonly ruleId: string; readonly error: string }[];
}

export type ExecCommandFn = (
  cmd: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env: Record<string, string | undefined>;
    readonly timeout: number;
  },
) => Promise<string>;

export interface AutomationEventBusOptions {
  readonly getRules: () => readonly ScheduleRule[];
  readonly onTrigger: (event: AutomationTriggerEvent) => Promise<void> | void;
  readonly getHttpProxy?: () => string | undefined;
  readonly getGitLabToken?: () => Promise<string | undefined> | string | undefined;
  readonly getGitLabBaseUrl?: () => Promise<string | undefined> | string | undefined;
  readonly fetchImpl?: FetchLike;
  readonly execCommand?: ExecCommandFn;
  readonly cooldownMs?: number;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  readonly loadSeenIds?: () => readonly string[] | undefined;
  readonly saveSeenIds?: (ids: readonly string[]) => Promise<void> | void;
}

/**
 * 常量时间校验 Webhook HMAC-SHA256 签名。
 * 支持 `sha256=<hex>` 与裸 `<hex>` 两种格式。
 */
export function verifyWebhookSignature(
  rawBody: string | Buffer,
  secret: string,
  signatureHeader?: string,
): boolean {
  if (!secret || !signatureHeader) return false;
  const trimmed = signatureHeader.trim();
  if (!trimmed) return false;
  const hex = trimmed.toLowerCase().startsWith('sha256=') ? trimmed.slice(7).trim() : trimmed;
  if (!/^[0-9a-f]{64}$/iu.test(hex)) return false;

  const expectedHex = createHmac('sha256', secret).update(rawBody).digest('hex');
  const providedBuf = Buffer.from(hex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function getHeader(
  headers: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string') {
      return v;
    }
  }
  return undefined;
}

function truncateSummary(text: string): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= MAX_EVENT_SUMMARY_LEN) return clean;
  return `${clean.slice(0, MAX_EVENT_SUMMARY_LEN - 1)}…`;
}

function formatWebhookSummary(
  headers: Readonly<Record<string, string | undefined>>,
  parsedPayload: unknown,
): string {
  const eventHeader =
    getHeader(headers, 'x-github-event') ??
    getHeader(headers, 'x-gitlab-event') ??
    getHeader(headers, 'x-event-type');
  const parts: string[] = [];
  if (eventHeader?.trim()) parts.push(eventHeader.trim());

  if (parsedPayload && typeof parsedPayload === 'object' && !Array.isArray(parsedPayload)) {
    const obj = parsedPayload as Record<string, unknown>;
    if (typeof obj.action === 'string' && obj.action.trim()) parts.push(obj.action.trim());
    const repo = obj.repository as Record<string, unknown> | undefined;
    const repoName =
      (typeof repo?.full_name === 'string' && repo.full_name) ||
      (typeof obj.project === 'object' && obj.project !== null
        ? typeof (obj.project as Record<string, unknown>).path_with_namespace === 'string'
          ? ((obj.project as Record<string, unknown>).path_with_namespace as string)
          : undefined
        : undefined);
    if (repoName) parts.push(repoName);
    if (typeof obj.ref === 'string' && obj.ref.trim()) parts.push(obj.ref.trim());
    if (typeof obj.title === 'string' && obj.title.trim()) parts.push(obj.title.trim());
    else if (typeof obj.summary === 'string' && obj.summary.trim()) parts.push(obj.summary.trim());
    else if (typeof obj.message === 'string' && obj.message.trim()) parts.push(obj.message.trim());
  }

  return truncateSummary(parts.length > 0 ? parts.join(' · ') : 'Webhook event received');
}

function defaultExecCommand(
  cmd: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env: Record<string, string | undefined>;
    readonly timeout: number;
  },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args], {
      cwd: options.cwd,
      env: options.env as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const maxBytes = 2 * 1024 * 1024;
    let settled = false;
    let outBytes = 0;
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`Command timed out after ${options.timeout}ms: ${cmd}`));
    }, options.timeout);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes <= maxBytes) chunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errChunks.length < 32) errChunks.push(chunk);
    });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve(Buffer.concat(chunks).toString('utf8'));
      } else {
        const errText = Buffer.concat(errChunks).toString('utf8').trim();
        reject(new Error(errText || `Command exited with code ${code ?? 'unknown'}`));
      }
    });
  });
}

interface ParsedRemote {
  readonly provider: 'github' | 'gitlab';
  readonly host: string;
  readonly projectPath: string;
}

function parseGitRemoteUrl(rawUrl: string): ParsedRemote | undefined {
  const trimmed = rawUrl.trim().replace(/\.git$/iu, '');
  if (!trimmed) return undefined;

  let host: string | undefined;
  let pathPart: string | undefined;

  const scpMatch = /^git@([^:]+):(.+)$/iu.exec(trimmed);
  if (scpMatch) {
    host = scpMatch[1]?.trim().toLowerCase();
    pathPart = scpMatch[2]?.replace(/^\/+/u, '');
  } else {
    try {
      const url = new URL(trimmed);
      host = url.hostname.toLowerCase();
      pathPart = url.pathname.replace(/^\/+|\/+$/gu, '');
    } catch {
      return undefined;
    }
  }

  if (!host || !pathPart) return undefined;
  if (host === 'github.com' || host.endsWith('.github.com')) {
    return { provider: 'github', host, projectPath: pathPart };
  }
  if (host.includes('gitlab')) {
    return { provider: 'gitlab', host, projectPath: pathPart };
  }
  return undefined;
}

export class AutomationEventBus {
  private readonly getRules: () => readonly ScheduleRule[];
  private readonly onTrigger: (event: AutomationTriggerEvent) => Promise<void> | void;
  private readonly getHttpProxy?: () => string | undefined;
  private readonly getGitLabToken?: () => Promise<string | undefined> | string | undefined;
  private readonly getGitLabBaseUrl?: () => Promise<string | undefined> | string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly execCommand: ExecCommandFn;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly log?: (message: string) => void;
  private readonly saveSeenIds?: (ids: readonly string[]) => Promise<void> | void;

  private readonly lastTriggerAt = new Map<string, number>();
  private readonly lastRulePollAt = new Map<string, number>();
  private readonly seenIds = new Set<string>();
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private pollingInFlight = false;
  private disposed = false;

  constructor(options: AutomationEventBusOptions) {
    this.getRules = options.getRules;
    this.onTrigger = options.onTrigger;
    this.getHttpProxy = options.getHttpProxy;
    this.getGitLabToken = options.getGitLabToken;
    this.getGitLabBaseUrl = options.getGitLabBaseUrl;
    this.fetchImpl = options.fetchImpl ?? createProxyAwareFetch(() => this.getHttpProxy?.());
    this.execCommand = options.execCommand ?? defaultExecCommand;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log;
    this.saveSeenIds = options.saveSeenIds;

    const initialSeen = options.loadSeenIds?.();
    if (initialSeen) {
      for (const id of initialSeen.slice(-MAX_SEEN_EVENT_IDS)) {
        if (id) this.seenIds.add(id);
      }
    }
  }

  private checkAndMarkCooldown(ruleId: string, dedupKey: string): boolean {
    const nowMs = this.now();
    const compositeKey = `${ruleId}::${dedupKey}`;
    const last = this.lastTriggerAt.get(compositeKey);
    if (last !== undefined && nowMs - last < this.cooldownMs) {
      return false;
    }
    this.lastTriggerAt.set(compositeKey, nowMs);
    if (this.lastTriggerAt.size > 500) {
      const expireBefore = nowMs - Math.max(this.cooldownMs * 2, 60_000);
      for (const [k, ts] of this.lastTriggerAt) {
        if (ts < expireBefore) this.lastTriggerAt.delete(k);
      }
    }
    return true;
  }

  private rememberSeenId(eventId: string): boolean {
    if (this.seenIds.has(eventId)) return false;
    this.seenIds.add(eventId);
    if (this.seenIds.size > MAX_SEEN_EVENT_IDS) {
      const dropCount = this.seenIds.size - MAX_SEEN_EVENT_IDS;
      let dropped = 0;
      for (const id of this.seenIds) {
        this.seenIds.delete(id);
        dropped++;
        if (dropped >= dropCount) break;
      }
    }
    return true;
  }

  private async persistSeenIds(): Promise<void> {
    if (!this.saveSeenIds) return;
    await this.saveSeenIds([...this.seenIds]);
  }

  async dispatchWebhook(params: WebhookDispatchParams): Promise<WebhookDispatchResult> {
    const rule = this.getRules().find((r) => r.id === params.ruleId);
    if (!rule) {
      return { ok: false, triggered: false, statusCode: 404, reason: 'Rule not found' };
    }
    if (!rule.enabled) {
      return { ok: false, triggered: false, statusCode: 409, reason: 'Rule is disabled' };
    }
    if (rule.trigger?.kind !== 'event' || rule.trigger.source !== 'webhook') {
      return { ok: false, triggered: false, statusCode: 400, reason: 'Rule is not a webhook automation' };
    }

    const secret = params.getSecret ? (await params.getSecret(params.ruleId))?.trim() : undefined;
    if (!secret && !params.authenticatedByBearer) {
      return { ok: false, triggered: false, statusCode: 401, reason: 'Webhook secret not configured' };
    }
    if (secret && !params.authenticatedByBearer) {
      const sig256 =
        getHeader(params.headers, 'x-hub-signature-256') ??
        getHeader(params.headers, 'x-halo-signature-256');
      const haloSecretHeader = getHeader(params.headers, 'x-halo-webhook-secret');
      const sigValid = sig256
        ? verifyWebhookSignature(params.rawBody, secret, sig256)
        : haloSecretHeader
          ? verifyWebhookSignature(params.rawBody, secret, haloSecretHeader) ||
            timingSafeStringEqual(haloSecretHeader.trim(), secret)
          : false;
      if (!sigValid) {
        return { ok: false, triggered: false, statusCode: 401, reason: 'Invalid webhook signature' };
      }
    }

    let parsedPayload: unknown;
    const rawStr = Buffer.isBuffer(params.rawBody) ? params.rawBody.toString('utf8') : params.rawBody;
    if (rawStr.trim()) {
      try {
        parsedPayload = JSON.parse(rawStr);
      } catch {
        parsedPayload = undefined;
      }
    }

    const eventSummary = formatWebhookSummary(params.headers, parsedPayload);
    const deliveryId =
      getHeader(params.headers, 'x-github-delivery') ??
      getHeader(params.headers, 'x-gitlab-event-uuid') ??
      getHeader(params.headers, 'x-delivery-id');
    const dedupKey = deliveryId?.trim()
      ? `delivery:${deliveryId.trim()}`
      : `body:${createHash('sha256').update(params.rawBody).digest('hex').slice(0, 16)}`;

    if (!this.checkAndMarkCooldown(rule.id, dedupKey)) {
      return {
        ok: true,
        triggered: false,
        statusCode: 202,
        reason: 'Deduplicated within cooldown window',
        eventSummary,
      };
    }

    await this.onTrigger({
      rule,
      source: 'webhook',
      eventSummary,
      dedupKey,
      ...(parsedPayload !== undefined ? { payload: parsedPayload } : {}),
    });

    return { ok: true, triggered: true, statusCode: 202, eventSummary };
  }

  async dispatchGitHook(params: GitHookDispatchParams): Promise<GitHookDispatchResult> {
    const matched = findMatchingEventRules(this.getRules(), {
      source: 'git-hook',
      repoPath: params.repoPath,
      branch: params.branch,
      hookEvent: params.hookEvent,
    });

    const triggeredRuleIds: string[] = [];
    const skippedRuleIds: string[] = [];
    const branchLabel = params.branch?.trim() ? ` (${params.branch.trim()})` : '';
    const eventSummary = truncateSummary(
      params.summary?.trim() || `git ${params.hookEvent}${branchLabel}`,
    );
    const dedupKey = `git-hook:${params.hookEvent}:${params.repoPath}:${params.branch ?? ''}:${eventSummary}`;

    for (const rule of matched) {
      if (!this.checkAndMarkCooldown(rule.id, dedupKey)) {
        skippedRuleIds.push(rule.id);
        continue;
      }
      await this.onTrigger({
        rule,
        source: 'git-hook',
        eventSummary,
        dedupKey,
      });
      triggeredRuleIds.push(rule.id);
    }

    return {
      matched: matched.length,
      triggeredRuleIds,
      skippedRuleIds,
    };
  }

  async dispatchTestEvent(ruleId: string, summary?: string): Promise<TestEventDispatchResult> {
    const rule = this.getRules().find((r) => r.id === ruleId);
    if (!rule) {
      return { ok: false, triggered: false, ruleId, reason: 'Rule not found' };
    }
    const source: AutomationEventSource =
      rule.trigger?.kind === 'event' ? rule.trigger.source : 'webhook';
    const eventSummary = truncateSummary(summary?.trim() || `Test event (${source})`);
    await this.onTrigger({
      rule,
      source,
      eventSummary,
      dedupKey: `test:${this.now()}`,
      isTest: true,
    });
    return { ok: true, triggered: true, ruleId, eventSummary };
  }

  startPolling(intervalMs = DEFAULT_POLL_TICK_MS): void {
    if (this.disposed || this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.pollExternalEvents().catch((err) => {
        this.log?.(`[automation-events] poll failed: ${describeFetchError(err)}`);
      });
    }, intervalMs);
    this.pollTimer.unref?.();
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopPolling();
    this.lastTriggerAt.clear();
    this.lastRulePollAt.clear();
  }

  async pollExternalEvents(options?: { readonly force?: boolean }): Promise<PollExternalEventsResult> {
    if (this.disposed || this.pollingInFlight) {
      return { checkedRuleIds: [], triggeredRuleIds: [], errors: [] };
    }
    this.pollingInFlight = true;
    const checkedRuleIds: string[] = [];
    const triggeredRuleIds: string[] = [];
    const errors: { ruleId: string; error: string }[] = [];
    let seenDirty = false;

    try {
      const nowMs = this.now();
      const pollableRules = this.getRules().filter(
        (r) =>
          r.enabled &&
          r.trigger?.kind === 'event' &&
          (r.trigger.source === 'github-pr-comment' || r.trigger.source === 'ci-failure'),
      );

      for (const rule of pollableRules) {
        if (this.disposed) break;
        const trigger = rule.trigger;
        if (
          trigger?.kind !== 'event' ||
          (trigger.source !== 'github-pr-comment' && trigger.source !== 'ci-failure')
        ) {
          continue;
        }
        const source = trigger.source;
        const intervalMin = trigger.pollIntervalMinutes ?? DEFAULT_POLL_INTERVAL_MINUTES;
        const lastPolled = this.lastRulePollAt.get(rule.id);
        if (!options?.force && lastPolled !== undefined && nowMs - lastPolled < intervalMin * 60_000) {
          continue;
        }
        this.lastRulePollAt.set(rule.id, nowMs);
        checkedRuleIds.push(rule.id);

        try {
          const events = await this.fetchRuleExternalEvents(rule, source, trigger.branchFilter);
          for (const item of events) {
            const seenKey = `${rule.id}:${item.id}`;
            if (!this.rememberSeenId(seenKey)) continue;
            seenDirty = true;
            if (!this.checkAndMarkCooldown(rule.id, item.id)) continue;
            await this.onTrigger({
              rule,
              source,
              eventSummary: truncateSummary(item.summary),
              dedupKey: item.id,
              ...(item.payload !== undefined ? { payload: item.payload } : {}),
            });
            triggeredRuleIds.push(rule.id);
          }
        } catch (err) {
          errors.push({ ruleId: rule.id, error: describeFetchError(err) });
        }
      }

      if (seenDirty) {
        await this.persistSeenIds();
      }
      return { checkedRuleIds, triggeredRuleIds, errors };
    } finally {
      this.pollingInFlight = false;
    }
  }

  private async fetchRuleExternalEvents(
    rule: ScheduleRule,
    source: 'github-pr-comment' | 'ci-failure',
    branchFilter?: string,
  ): Promise<readonly { readonly id: string; readonly summary: string; readonly payload?: unknown }[]> {
    const env = processEnvWithProxy({}, this.getHttpProxy?.());
    let remoteRaw: string;
    try {
      remoteRaw = await this.execCommand('git', ['-C', rule.projectPath, 'remote', 'get-url', 'origin'], {
        cwd: rule.projectPath,
        env,
        timeout: GH_TIMEOUT_MS,
      });
    } catch {
      return [];
    }

    const remote = parseGitRemoteUrl(remoteRaw);
    if (!remote) return [];

    if (remote.provider === 'github') {
      return this.pollGitHub(rule.projectPath, source, branchFilter, env);
    }
    return this.pollGitLab(remote, source, branchFilter);
  }

  private async pollGitHub(
    cwd: string,
    source: 'github-pr-comment' | 'ci-failure',
    branchFilter: string | undefined,
    env: Record<string, string | undefined>,
  ): Promise<readonly { readonly id: string; readonly summary: string; readonly payload?: unknown }[]> {
    if (source === 'ci-failure') {
      const args = [
        'run',
        'list',
        '--status',
        'failure',
        '--limit',
        '5',
        '--json',
        'databaseId,name,headBranch,url,conclusion',
      ];
      if (branchFilter && !branchFilter.includes('*')) {
        args.push('--branch', branchFilter);
      }
      const stdout = await this.execCommand('gh', args, { cwd, env, timeout: GH_TIMEOUT_MS });
      const runs = JSON.parse(stdout) as Array<{
        databaseId?: number | string;
        name?: string;
        headBranch?: string;
        url?: string;
      }>;
      if (!Array.isArray(runs)) return [];
      return runs
        .filter((run) => run.databaseId !== undefined)
        .map((run) => ({
          id: `gh-run:${String(run.databaseId)}`,
          summary: `CI failed: ${run.name ?? 'workflow'}${run.headBranch ? ` (${run.headBranch})` : ''}`,
          payload: run,
        }));
    }

    const stdout = await this.execCommand(
      'gh',
      ['pr', 'list', '--state', 'open', '--limit', '5', '--json', 'number,title,headRefName,comments'],
      { cwd, env, timeout: GH_TIMEOUT_MS },
    );
    const prs = JSON.parse(stdout) as Array<{
      number?: number;
      title?: string;
      headRefName?: string;
      comments?: Array<{ id?: string; body?: string; author?: { login?: string } }>;
    }>;
    if (!Array.isArray(prs)) return [];

    const out: { id: string; summary: string; payload?: unknown }[] = [];
    for (const pr of prs) {
      if (branchFilter && !branchFilter.includes('*') && pr.headRefName !== branchFilter) continue;
      for (const comment of pr.comments ?? []) {
        if (!comment.id) continue;
        const author = comment.author?.login ? `@${comment.author.login}: ` : '';
        out.push({
          id: `gh-pr-comment:${comment.id}`,
          summary: `PR #${pr.number ?? '?'} comment ${author}${comment.body ?? ''}`,
          payload: { prNumber: pr.number, prTitle: pr.title, comment },
        });
      }
    }
    return out;
  }

  private async pollGitLab(
    remote: ParsedRemote,
    source: 'github-pr-comment' | 'ci-failure',
    branchFilter: string | undefined,
  ): Promise<readonly { readonly id: string; readonly summary: string; readonly payload?: unknown }[]> {
    const token = (await this.getGitLabToken?.())?.trim() || process.env.GITLAB_TOKEN?.trim();
    if (!token) return [];
    const configuredBaseUrl = (await this.getGitLabBaseUrl?.())?.trim() || process.env.GITLAB_BASE_URL?.trim();
    let allowedOrigin = 'https://gitlab.com';
    if (configuredBaseUrl) {
      try {
        const parsed = new URL(configuredBaseUrl);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          allowedOrigin = parsed.origin;
        }
      } catch {
        return [];
      }
    }
    let targetOrigin: string;
    try {
      targetOrigin = new URL(`https://${remote.host}`).origin;
    } catch {
      return [];
    }
    if (targetOrigin !== allowedOrigin) return [];
    const projectId = encodeURIComponent(remote.projectPath);
    const headers: Record<string, string> = { 'PRIVATE-TOKEN': token };

    if (source === 'ci-failure') {
      const refQuery = branchFilter && !branchFilter.includes('*') ? `&ref=${encodeURIComponent(branchFilter)}` : '';
      const url = `https://${remote.host}/api/v4/projects/${projectId}/pipelines?status=failed&per_page=5${refQuery}`;
      const res = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(GH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`GitLab pipelines API ${res.status}`);
      const pipelines = (await res.json()) as Array<{ id?: number; ref?: string; web_url?: string }>;
      if (!Array.isArray(pipelines)) return [];
      return pipelines
        .filter((p) => p.id !== undefined)
        .map((p) => ({
          id: `gl-pipeline:${String(p.id)}`,
          summary: `GitLab CI failed: pipeline #${p.id}${p.ref ? ` (${p.ref})` : ''}`,
          payload: p,
        }));
    }

    const mrUrl = `https://${remote.host}/api/v4/projects/${projectId}/merge_requests?state=opened&per_page=5`;
    const mrRes = await this.fetchImpl(mrUrl, { headers, signal: AbortSignal.timeout(GH_TIMEOUT_MS) });
    if (!mrRes.ok) throw new Error(`GitLab merge requests API ${mrRes.status}`);
    const mrs = (await mrRes.json()) as Array<{ iid?: number; title?: string; source_branch?: string }>;
    if (!Array.isArray(mrs)) return [];

    const out: { id: string; summary: string; payload?: unknown }[] = [];
    for (const mr of mrs) {
      if (mr.iid === undefined) continue;
      if (branchFilter && !branchFilter.includes('*') && mr.source_branch !== branchFilter) continue;
      const notesUrl = `https://${remote.host}/api/v4/projects/${projectId}/merge_requests/${mr.iid}/notes?per_page=5&sort=desc`;
      const notesRes = await this.fetchImpl(notesUrl, { headers, signal: AbortSignal.timeout(GH_TIMEOUT_MS) });
      if (!notesRes.ok) continue;
      const notes = (await notesRes.json()) as Array<{ id?: number; body?: string; author?: { username?: string }; system?: boolean }>;
      if (!Array.isArray(notes)) continue;
      for (const note of notes) {
        if (note.id === undefined || note.system) continue;
        const author = note.author?.username ? `@${note.author.username}: ` : '';
        out.push({
          id: `gl-mr-note:${String(note.id)}`,
          summary: `MR !${mr.iid} comment ${author}${note.body ?? ''}`,
          payload: { mrIid: mr.iid, mrTitle: mr.title, note },
        });
      }
    }
    return out;
  }
}
