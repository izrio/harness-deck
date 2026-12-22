/**
 * 内网私有化 GitLab 深度适配模块：
 * - 解析 Merge Request / Push / Pipeline Webhook
 * - 多仓库跨仓影响雷达（识别后端契约/DTO/API 变动并定位受影响的下游前端仓与负责人 AI）
 * - 私有 GitLab REST API 客户端（创建 MR、拉取 24h MR Review 评论、解析 CODEOWNERS）
 *
 * 注意：所有外网/内网 HTTP 请求通过调用方注入的 `fetchImpl` 发起（宿主中强制经由 `createProxyAwareFetch`）。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { CircleLinkedMr, CircleRadarAlertPayload, CircleRepoRoute } from '@harness-deck/shared';
import type { FetchLike } from '../../providers/proxyFetch.ts';
import type { GitlabReviewNoteInput } from './evolution.ts';

export type ParsedGitlabWebhookEvent =
  | {
      readonly kind: 'merge_request';
      readonly projectPath: string;
      readonly projectId?: number;
      readonly iid: number;
      readonly title: string;
      readonly action: string;
      readonly state: string;
      readonly url: string;
      readonly sourceBranch: string;
      readonly targetBranch: string;
      readonly authorUsername: string;
      readonly changedPaths: readonly string[];
    }
  | {
      readonly kind: 'pipeline';
      readonly projectPath: string;
      readonly projectId?: number;
      readonly pipelineId: number;
      readonly status: string;
      readonly ref: string;
      readonly commitSha?: string;
      readonly authorUsername?: string;
      readonly failedJobs: readonly { readonly name: string; readonly stage?: string }[];
      readonly url?: string;
    }
  | {
      readonly kind: 'push';
      readonly projectPath: string;
      readonly projectId?: number;
      readonly ref: string;
      readonly authorUsername: string;
      readonly commits: readonly {
        readonly id: string;
        readonly message: string;
        readonly modified: readonly string[];
        readonly added: readonly string[];
      }[];
    };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asStringList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

/** 解析 GitLab Webhook 原始 JSON 与 `X-Gitlab-Event` 请求头。 */
export function parseGitlabWebhook(eventHeader: string | undefined, rawBody: unknown): ParsedGitlabWebhookEvent | undefined {
  const body = asRecord(rawBody);
  if (!body) return undefined;
  const objectKind = asString(body.object_kind) ?? '';
  const project = asRecord(body.project);
  const projectPath = asString(project?.path_with_namespace) ?? asString(body.project_path);
  const projectId = asNumber(project?.id);
  if (!projectPath) return undefined;

  if (objectKind === 'merge_request' || eventHeader === 'Merge Request Hook') {
    const attrs = asRecord(body.object_attributes);
    const user = asRecord(body.user);
    const iid = asNumber(attrs?.iid);
    const title = asString(attrs?.title);
    if (!iid || !title) return undefined;

    // GitLab Webhook 标准载荷不总是带完整 diff，支持额外字段 `changed_paths` 或自定义代理透传
    const changedPaths = [
      ...asStringList(body.changed_paths),
      ...asStringList(attrs?.changed_paths),
    ];
    return {
      kind: 'merge_request',
      projectPath,
      ...(projectId ? { projectId } : {}),
      iid,
      title,
      action: asString(attrs?.action) ?? 'update',
      state: asString(attrs?.state) ?? 'opened',
      url: asString(attrs?.url) ?? '',
      sourceBranch: asString(attrs?.source_branch) ?? '',
      targetBranch: asString(attrs?.target_branch) ?? 'main',
      authorUsername: asString(user?.username) ?? asString(user?.name) ?? 'unknown',
      changedPaths,
    };
  }

  if (objectKind === 'pipeline' || eventHeader === 'Pipeline Hook') {
    const attrs = asRecord(body.object_attributes);
    const commit = asRecord(body.commit);
    const user = asRecord(body.user);
    const pipelineId = asNumber(attrs?.id);
    const status = asString(attrs?.status);
    if (!pipelineId || !status) return undefined;
    const rawBuilds = Array.isArray(body.builds) ? body.builds : [];
    const failedJobs: { readonly name: string; readonly stage?: string }[] = [];
    for (const item of rawBuilds) {
      const b = asRecord(item);
      if (b && asString(b.status) === 'failed') {
        const name = asString(b.name);
        const stage = asString(b.stage);
        if (name) failedJobs.push({ name, ...(stage ? { stage } : {}) });
      }
    }
    const sha = asString(attrs?.sha) ?? asString(commit?.id);
    const author = asString(user?.username) ?? asString(asRecord(commit?.author)?.name);
    const url = asString(attrs?.url) ?? (asString(project?.web_url) ? `${asString(project?.web_url)}/-/pipelines/${pipelineId}` : undefined);
    return {
      kind: 'pipeline',
      projectPath,
      ...(projectId ? { projectId } : {}),
      pipelineId,
      status,
      ref: asString(attrs?.ref) ?? 'main',
      ...(sha ? { commitSha: sha } : {}),
      ...(author ? { authorUsername: author } : {}),
      failedJobs,
      ...(url ? { url } : {}),
    };
  }

  if (objectKind === 'push' || eventHeader === 'Push Hook') {
    const rawCommits = Array.isArray(body.commits) ? body.commits : [];
    const commits = rawCommits
      .map((item) => asRecord(item))
      .filter((c): c is Record<string, unknown> => Boolean(c))
      .map((c) => ({
        id: asString(c.id) ?? '',
        message: asString(c.message) ?? '',
        modified: asStringList(c.modified),
        added: asStringList(c.added),
      }))
      .filter((c) => c.id.length > 0);
    return {
      kind: 'push',
      projectPath,
      ...(projectId ? { projectId } : {}),
      ref: asString(body.ref) ?? '',
      authorUsername: asString(body.user_username) ?? asString(body.user_name) ?? 'unknown',
      commits,
    };
  }

  return undefined;
}

const CONTRACT_CHANGE_PATH_RE =
  /(?:controller|router|route|dto|schema|openapi|swagger|proto|graphql|contract|api\/|endpoints?\/|models?\/|types?\/)/iu;

const CONTRACT_CHANGE_TITLE_RE =
  /(?:api|dto|接口|字段|契约|协议|schema|openapi|返回值|入参|枚举|错误码|breaking)/iu;

/**
 * 跨仓 MR 影响雷达：当后端/公共仓 MR 改动契约路径或接口标题时，自动定位所有下游受影响仓库与负责人 AI。
 */
export function analyzeCrossRepoMrImpact(
  event: Extract<ParsedGitlabWebhookEvent, { readonly kind: 'merge_request' }>,
  routes: readonly CircleRepoRoute[],
): CircleRadarAlertPayload | undefined {
  const sourceRoute = routes.find(
    (r) =>
      r.gitlabProjectPath.toLowerCase() === event.projectPath.toLowerCase() ||
      (event.projectId !== undefined && r.gitlabProjectId === event.projectId),
  );
  if (!sourceRoute) return undefined;

  const contractPaths = event.changedPaths.filter((p) => CONTRACT_CHANGE_PATH_RE.test(p));
  const titleHitsContract = CONTRACT_CHANGE_TITLE_RE.test(event.title);
  if (contractPaths.length === 0 && !titleHitsContract) return undefined;

  const sourceRole = sourceRoute.roleTag.toLowerCase();
  const isUpstreamBackend = /(?:back|api|server|core|shared|common|后端|服务)/u.test(sourceRole);
  const downstreamRoutes = routes.filter((r) => {
    if (r.repoKey === sourceRoute.repoKey) return false;
    if (isUpstreamBackend) {
      return /(?:front|web|h5|app|mobile|client|ui|前端)/u.test(r.roleTag.toLowerCase());
    }
    return true;
  });

  if (downstreamRoutes.length === 0) return undefined;

  const assignedHandles = [
    ...new Set(downstreamRoutes.flatMap((r) => r.ownerHandles)),
  ];
  const fingerprint = createHash('sha1')
    .update(`mr-impact:${sourceRoute.repoKey}:${event.iid}:${contractPaths.join(',')}`)
    .digest('hex')
    .slice(0, 16);

  return {
    id: `radar-${randomUUID().slice(0, 8)}`,
    fingerprint,
    severity: contractPaths.length > 0 ? 'high' : 'medium',
    sourceKind: 'mr_impact',
    title: `跨仓接口变更雷达 · ${sourceRoute.repoKey} !${event.iid}`,
    summary: `检测到上游仓库 ${sourceRoute.repoKey} 的 MR「${event.title}」涉及契约变更${contractPaths.length > 0 ? `（${contractPaths.slice(0, 3).join(', ')}）` : ''}，可能影响下游 ${downstreamRoutes.map((r) => r.repoKey).join(' / ')}。`,
    sourceRepo: sourceRoute.repoKey,
    affectedRepos: downstreamRoutes.map((r) => r.repoKey),
    ...(contractPaths[0] ? { filePath: contractPaths[0] } : {}),
    assignedHandles,
    ...(event.url ? { gitlabMrUrl: event.url } : {}),
  };
}

/** 根据路由表目录映射 + 仓库默认负责人解析问题文件的责任人 AI handles。 */
export function resolveRouteOwners(
  route: CircleRepoRoute,
  filePath?: string,
  fallbackAuthorHandle?: string,
): readonly string[] {
  if (filePath && route.directoryOwners) {
    const cleanPath = filePath.replace(/\\/gu, '/').replace(/^\/+/u, '');
    for (const [pattern, owners] of Object.entries(route.directoryOwners)) {
      const prefix = pattern.replace(/\*+.*$/u, '').replace(/^\/+|\/+$/gu, '');
      if (prefix && cleanPath.startsWith(prefix) && owners.length > 0) {
        return owners;
      }
    }
  }
  if (fallbackAuthorHandle) return [fallbackAuthorHandle];
  return route.ownerHandles;
}

/** 解析 GitLab `CODEOWNERS` 文件，返回 `pattern -> ownerHandles` 映射。 */
export function parseCodeowners(content: string): Record<string, readonly string[]> {
  const map: Record<string, readonly string[]> = {};
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('[')) continue;
    const parts = line.split(/\s+/u);
    if (parts.length < 2) continue;
    const pattern = parts[0]!;
    const owners = parts
      .slice(1)
      .map((token) => token.replace(/^@/u, '').trim())
      .filter(Boolean);
    if (owners.length > 0) {
      map[pattern] = owners;
    }
  }
  return map;
}

export interface GitlabApiClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetchImpl: FetchLike;
}

/** 轻量私有化 GitLab v4 REST API 客户端。 */
export class GitlabApiClient {
  private readonly apiBase: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: GitlabApiClientOptions) {
    this.apiBase = `${options.baseUrl.replace(/\/+$/u, '')}/api/v4`;
    this.token = options.token;
    this.fetchImpl = options.fetchImpl;
  }

  private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers);
    headers.set('PRIVATE-TOKEN', this.token);
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const response = await this.fetchImpl(`${this.apiBase}${path}`, {
      ...init,
      headers,
      signal: init?.signal ?? AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      throw new Error(`GitLab API ${response.status}: ${bodyText.slice(0, 200)}`);
    }
    return (await response.json()) as T;
  }

  /** 在私有 GitLab 业务仓创建 Merge Request（供 L3 自动提 MR 与三振晋升硬门禁 MR 使用）。 */
  async createMergeRequest(params: {
    readonly projectPath: string;
    readonly repoKey: string;
    readonly sourceBranch: string;
    readonly targetBranch: string;
    readonly title: string;
    readonly description: string;
    readonly labels?: readonly string[];
    readonly redGreenPassed?: boolean;
  }): Promise<CircleLinkedMr> {
    const encodedProject = encodeURIComponent(params.projectPath);
    const data = await this.requestJson<{
      readonly iid: number;
      readonly title: string;
      readonly web_url: string;
      readonly state: string;
    }>(`/projects/${encodedProject}/merge_requests`, {
      method: 'POST',
      body: JSON.stringify({
        source_branch: params.sourceBranch,
        target_branch: params.targetBranch,
        title: params.title,
        description: params.description,
        labels: (params.labels ?? ['halo-circle', 'halo-ai']).join(','),
        remove_source_branch: true,
      }),
    });
    return {
      repoKey: params.repoKey,
      gitlabProjectPath: params.projectPath,
      iid: data.iid,
      title: data.title,
      url: data.web_url,
      branch: params.sourceBranch,
      status: data.state === 'merged' ? 'merged' : data.state === 'closed' ? 'closed' : 'open',
      ciStatus: 'pending',
      ...(params.redGreenPassed !== undefined ? { redGreenPassed: params.redGreenPassed } : {}),
    };
  }

  /** 拉取最近更新的 MR Review 评论，供夜间复盘官 Bot 吸收团队人工纠偏信号。 */
  async listRecentMrReviewNotes(params: {
    readonly projectPath: string;
    readonly repoKey: string;
    readonly updatedAfterIso: string;
  }): Promise<readonly GitlabReviewNoteInput[]> {
    const encodedProject = encodeURIComponent(params.projectPath);
    const mrs = await this.requestJson<
      readonly {
        readonly iid: number;
        readonly web_url: string;
        readonly sha?: string;
      }[]
    >(
      `/projects/${encodedProject}/merge_requests?state=all&order_by=updated_at&sort=desc&per_page=15&updated_after=${encodeURIComponent(params.updatedAfterIso)}`,
    );

    const collected: GitlabReviewNoteInput[] = [];
    for (const mr of mrs.slice(0, 10)) {
      const notes = await this.requestJson<
        readonly {
          readonly id: number;
          readonly system?: boolean;
          readonly body?: string;
          readonly created_at?: string;
          readonly author?: { readonly username?: string };
          readonly position?: { readonly new_path?: string };
        }[]
      >(`/projects/${encodedProject}/merge_requests/${mr.iid}/notes?per_page=40`);

      for (const note of notes) {
        if (note.system || !note.body) continue;
        collected.push({
          id: String(note.id),
          body: note.body,
          authorUsername: note.author?.username ?? 'reviewer',
          createdAt: note.created_at ?? new Date().toISOString(),
          mrUrl: mr.web_url,
          repoKey: params.repoKey,
          ...(note.position?.new_path ? { filePath: note.position.new_path } : {}),
          ...(mr.sha ? { commitHash: mr.sha } : {}),
        });
      }
    }
    return collected;
  }
}
