/**
 * PR / CI / Issue 工作流服务（F3）：
 * - 自动识别 GitHub / GitLab 远端托管平台；
 * - 拉取当前分支失败 CI 日志（GitHub `gh` / GitLab REST API）；
 * - 拉取 PR / MR 评审评论（含行级 Diff 评论）；
 * - 解析并拉取 Issue / PR 上下文以创建对应 worktree 并预填 Prompt。
 *
 * 所有外部 HTTP 请求均经 `createProxyAwareFetch` 并以 `describeFetchError` 展开错误；
 * 所有外部子进程均注入 `processEnvWithProxy`、`stdin: 'ignore'` 与超时保护（timer.unref）。
 */
import { spawn } from 'node:child_process';
import type {
  SourceControlCiLogItem,
  SourceControlCiLogsResult,
  SourceControlPrReviewComment,
  SourceControlPrReviewsResult,
} from '@harness-deck/shared';
import { processEnvWithProxy } from '../backend/host.ts';
import { createProxyAwareFetch, describeFetchError, type FetchLike } from '../providers/proxyFetch.ts';

const CMD_TIMEOUT_MS = 15_000;
const HTTP_TIMEOUT_MS = 15_000;
const MAX_CMD_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_LOG_TAIL_BYTES = 40_000;
const MAX_FAILED_RUNS = 5;

export interface RemoteForgeInfo {
  readonly forge: 'github' | 'gitlab' | 'unknown';
  readonly host?: string;
  readonly ownerRepo?: string;
  readonly remoteUrl?: string;
}

export interface ParsedIssueOrPrReference {
  readonly kind?: 'issue' | 'pr';
  readonly number: number;
  readonly forge?: 'github' | 'gitlab';
  readonly host?: string;
  readonly ownerRepo?: string;
  readonly url?: string;
}

export interface IssueOrPrContext {
  readonly kind: 'issue' | 'pr';
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url?: string;
  readonly suggestedBranch: string;
  readonly headRefName?: string;
  readonly formattedPrompt: string;
}

export interface ExecFileResult {
  readonly stdout: string;
  readonly stderr: string;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeout?: number;
    readonly maxBuffer?: number;
    readonly windowsHide?: boolean;
  },
) => Promise<ExecFileResult>;

const ANSI_PATTERN =
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/gu;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

/** 去除 ANSI 转义并保留末尾不超过 `maxBytes` UTF-8 字节的日志内容。 */
export function boundLogTail(text: string, maxBytes = MAX_LOG_TAIL_BYTES): string {
  const cleaned = stripAnsi(text).replace(/\r\n/gu, '\n');
  const buf = Buffer.from(cleaned, 'utf8');
  if (buf.length <= maxBytes) return cleaned;
  let start = buf.length - maxBytes;
  // 跳过可能位于多字节字符中间的 UTF-8 续字节（10xxxxxx）
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return `...(truncated)...\n${buf.subarray(start).toString('utf8')}`;
}

/** 默认子进程执行器：显式关闭 stdin、设置超时并调用 `timer.unref?.()`。 */
const defaultExecFile: ExecFileFn = (file, args, options) =>
  new Promise<ExecFileResult>((resolve, reject) => {
    const child = spawn(file, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: options.windowsHide ?? true,
    });
    const maxBuffer = options.maxBuffer ?? MAX_CMD_BUFFER_BYTES;
    const timeoutMs = options.timeout ?? CMD_TIMEOUT_MS;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        reject(err);
      } else {
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      }
    };

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      const err = new Error(`${file} timed out after ${String(timeoutMs)}ms`);
      finish(err);
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutLen >= maxBuffer) return;
      const slice = stdoutLen + chunk.length > maxBuffer ? chunk.subarray(0, maxBuffer - stdoutLen) : chunk;
      stdoutChunks.push(slice);
      stdoutLen += slice.length;
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrLen >= maxBuffer) return;
      const slice = stderrLen + chunk.length > maxBuffer ? chunk.subarray(0, maxBuffer - stderrLen) : chunk;
      stderrChunks.push(slice);
      stderrLen += slice.length;
    });

    child.once('error', (err) => {
      finish(err);
    });

    child.once('close', (code) => {
      if (settled) return;
      if (code === 0) {
        finish();
        return;
      }
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
      const err = new Error(stderrText || `${file} exited with code ${String(code ?? -1)}`);
      (err as Error & { stderr?: string }).stderr = stderrText;
      finish(err);
    });
  });

function classifyForgeHost(host: string): 'github' | 'gitlab' | 'unknown' {
  const lower = host.toLowerCase();
  if (lower === 'github.com' || lower.includes('github')) return 'github';
  if (lower === 'gitlab.com' || lower.includes('gitlab')) return 'gitlab';
  return 'unknown';
}

function normalizeOwnerRepo(rawPath: string): string | undefined {
  const cleaned = rawPath
    .trim()
    .replace(/^\/+|\/+$/gu, '')
    .replace(/\.git$/iu, '');
  if (!cleaned || !cleaned.includes('/')) return undefined;
  return cleaned;
}

function parseRemoteUrl(remoteUrl: string): RemoteForgeInfo {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return { forge: 'unknown' };

  // SCP 风格：git@github.com:owner/repo.git
  const scpMatch = /^[^@\s]+@([^:/\s]+):(.+)$/u.exec(trimmed);
  if (scpMatch && !trimmed.includes('://')) {
    const host = scpMatch[1]!;
    const ownerRepo = normalizeOwnerRepo(scpMatch[2]!);
    return {
      forge: classifyForgeHost(host),
      host,
      ...(ownerRepo ? { ownerRepo } : {}),
      remoteUrl: trimmed,
    };
  }

  try {
    const url = new URL(trimmed);
    const host = url.hostname;
    const ownerRepo = normalizeOwnerRepo(url.pathname);
    return {
      forge: classifyForgeHost(host),
      host,
      ...(ownerRepo ? { ownerRepo } : {}),
      remoteUrl: trimmed,
    };
  } catch {
    return { forge: 'unknown', remoteUrl: trimmed };
  }
}

/** 从 `git remote get-url origin` 检测远端托管平台。 */
export async function detectRemoteForge(
  cwd: string,
  deps?: { readonly execFileFn?: ExecFileFn; readonly httpProxy?: string },
): Promise<RemoteForgeInfo> {
  const execFn = deps?.execFileFn ?? defaultExecFile;
  try {
    const { stdout } = await execFn('git', ['-C', cwd, 'remote', 'get-url', 'origin'], {
      cwd,
      env: processEnvWithProxy({}, deps?.httpProxy) as NodeJS.ProcessEnv,
      timeout: CMD_TIMEOUT_MS,
      windowsHide: true,
    });
    return parseRemoteUrl(stdout);
  } catch {
    return { forge: 'unknown' };
  }
}

/**
 * 解析 Issue 或 PR/MR 引用字符串。
 * 支持：`#123`、`123`、GitHub issue/pull URL、GitLab issue/merge_requests URL（含多级 group）。
 */
export function parseIssueOrPrReference(reference: string): ParsedIssueOrPrReference | undefined {
  const trimmed = reference.trim();
  if (!trimmed) return undefined;

  const numMatch = /^#?([1-9]\d*)$/u.exec(trimmed);
  if (numMatch) {
    return { number: Number.parseInt(numMatch[1]!, 10) };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;

  const host = url.hostname;
  const pathname = url.pathname.replace(/\/+$/u, '');

  // GitLab: /group(/subgroup)/repo/-/issues/123 或 /-/merge_requests/123
  const glMatch = /^\/(.+?)\/-\/(issues|merge_requests)\/([1-9]\d*)(?:\/.*)?$/u.exec(pathname);
  if (glMatch) {
    const ownerRepo = normalizeOwnerRepo(glMatch[1]!);
    if (!ownerRepo) return undefined;
    const kind = glMatch[2] === 'merge_requests' ? 'pr' : 'issue';
    return {
      kind,
      number: Number.parseInt(glMatch[3]!, 10),
      forge: 'gitlab',
      host,
      ownerRepo,
      url: url.toString(),
    };
  }

  // GitHub: /owner/repo/issues/123 或 /owner/repo/pull/123
  const ghMatch = /^\/([^/]+\/[^/]+)\/(issues|pull)\/([1-9]\d*)(?:\/.*)?$/u.exec(pathname);
  if (ghMatch) {
    const ownerRepo = normalizeOwnerRepo(ghMatch[1]!);
    if (!ownerRepo) return undefined;
    const kind = ghMatch[2] === 'pull' ? 'pr' : 'issue';
    return {
      kind,
      number: Number.parseInt(ghMatch[3]!, 10),
      forge: 'github',
      host,
      ownerRepo,
      url: url.toString(),
    };
  }

  return undefined;
}

function resolveAllowedGitLabOrigin(params?: {
  readonly gitlabAllowedOrigin?: string;
  readonly gitlabBaseUrl?: string;
}): string {
  const candidates = [
    params?.gitlabAllowedOrigin?.trim(),
    params?.gitlabBaseUrl?.trim(),
    process.env.GITLAB_BASE_URL?.trim(),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.origin;
      }
    } catch {
      // ignore invalid URL
    }
  }
  return 'https://gitlab.com';
}

function resolveGitLabTokenForHost(
  host: string,
  params: {
    readonly gitlabToken?: string;
    readonly gitlabAllowedOrigin?: string;
    readonly gitlabBaseUrl?: string;
  },
): string | undefined {
  const token = params.gitlabToken?.trim() || process.env.GITLAB_TOKEN?.trim() || undefined;
  if (!token) return undefined;
  const allowedOrigin = resolveAllowedGitLabOrigin(params);
  let targetOrigin: string;
  try {
    targetOrigin = new URL(`https://${host}`).origin;
  } catch {
    return undefined;
  }
  return targetOrigin === allowedOrigin ? token : undefined;
}

function createFetch(httpProxy?: string, fetchFn?: typeof fetch): FetchLike {
  if (fetchFn) return (input, init) => fetchFn(input, init);
  return createProxyAwareFetch(() => httpProxy);
}

function gitlabHeaders(token?: string): Record<string, string> {
  return {
    Accept: 'application/json',
    ...(token ? { 'PRIVATE-TOKEN': token } : {}),
  };
}

function gitlabProjectApiBase(host: string, ownerRepo: string): string {
  return `https://${host}/api/v4/projects/${encodeURIComponent(ownerRepo)}`;
}

async function resolveCurrentBranch(
  cwd: string,
  explicitBranch: string | undefined,
  execFn: ExecFileFn,
  httpProxy?: string,
): Promise<string | undefined> {
  const trimmed = explicitBranch?.trim();
  if (trimmed) return trimmed;
  try {
    const { stdout } = await execFn('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      env: processEnvWithProxy({}, httpProxy) as NodeJS.ProcessEnv,
      timeout: CMD_TIMEOUT_MS,
      windowsHide: true,
    });
    const branch = stdout.trim();
    return branch && branch !== 'HEAD' ? branch : undefined;
  } catch {
    return undefined;
  }
}

function buildCiLogsPrompt(branch: string | undefined, items: readonly SourceControlCiLogItem[]): string | undefined {
  if (items.length === 0) return undefined;
  const header = branch
    ? `The following CI checks failed on branch \`${branch}\`. Please investigate and fix them:`
    : 'The following CI checks failed. Please investigate and fix them:';
  const sections = items.map((item, idx) => {
    const title = item.url ? `### ${String(idx + 1)}. ${item.name} (${item.url})` : `### ${String(idx + 1)}. ${item.name}`;
    return `${title}\nStatus: ${item.status}\n\n\`\`\`text\n${item.logTail.trim()}\n\`\`\``;
  });
  return `${header}\n\n${sections.join('\n\n')}`;
}

function buildPrReviewsPrompt(
  prNumber: number | undefined,
  prUrl: string | undefined,
  title: string | undefined,
  comments: readonly SourceControlPrReviewComment[],
): string | undefined {
  if (comments.length === 0) return undefined;
  const label = prNumber ? `PR/MR #${String(prNumber)}` : 'PR/MR';
  const heading = title ? `${label}: ${title}` : label;
  const linkLine = prUrl ? `\nURL: ${prUrl}` : '';
  const intro = `Please address the following review feedback on ${heading}:${linkLine}`;
  const sections = comments.map((comment, idx) => {
    const loc = comment.path
      ? ` — \`${comment.path}${comment.line !== undefined ? `:${String(comment.line)}` : ''}\``
      : '';
    const hunk = comment.diffHunk ? `\n\`\`\`diff\n${comment.diffHunk.trim()}\n\`\`\`` : '';
    const url = comment.url ? `\nLink: ${comment.url}` : '';
    return `### ${String(idx + 1)}. ${comment.author} (${comment.kind})${loc}${url}${hunk}\n${comment.body.trim()}`;
  });
  return `${intro}\n\n${sections.join('\n\n')}`;
}

function slugifyBranchTitle(title: string, maxLen = 40): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, maxLen)
    .replace(/-+$/gu, '');
  return slug;
}

function buildIssueOrPrPrompt(info: {
  readonly kind: 'issue' | 'pr';
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url?: string;
  readonly suggestedBranch: string;
}): string {
  const label = info.kind === 'pr' ? `PR/MR #${String(info.number)}` : `Issue #${String(info.number)}`;
  const lines = [`Work on ${label}: ${info.title}`, `Branch: \`${info.suggestedBranch}\``];
  if (info.url) lines.push(`URL: ${info.url}`);
  const body = info.body.trim();
  if (body) {
    lines.push('', '## Description', '', body);
  }
  lines.push('', 'Please review the requirements above and implement/address them carefully.');
  return lines.join('\n');
}

function errorMessage(error: unknown): string {
  return describeFetchError(error);
}

/**
 * 拉取当前分支失败的 CI 日志（GitHub Actions `gh` 或 GitLab Pipelines API）。
 */
export async function fetchFailingCiLogs(params: {
  readonly cwd: string;
  readonly branch?: string;
  readonly httpProxy?: string;
  readonly gitlabToken?: string;
  readonly gitlabAllowedOrigin?: string;
  readonly gitlabBaseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly execFileFn?: ExecFileFn;
}): Promise<Omit<SourceControlCiLogsResult, 'requestId'>> {
  const execFn = params.execFileFn ?? defaultExecFile;
  const env = processEnvWithProxy({}, params.httpProxy) as NodeJS.ProcessEnv;
  const branch = await resolveCurrentBranch(params.cwd, params.branch, execFn, params.httpProxy);
  const forge = await detectRemoteForge(params.cwd, {
    execFileFn: execFn,
    ...(params.httpProxy ? { httpProxy: params.httpProxy } : {}),
  });

  if (forge.forge === 'github') {
    try {
      const listArgs = ['run', 'list', '--status', 'failure', '--json', 'databaseId,name,url', '--limit', String(MAX_FAILED_RUNS)];
      if (branch) listArgs.splice(2, 0, '--branch', branch);
      const { stdout: listOut } = await execFn('gh', listArgs, {
        cwd: params.cwd,
        env,
        timeout: CMD_TIMEOUT_MS,
        windowsHide: true,
      });
      const runs = JSON.parse(listOut) as Array<{ databaseId?: number; name?: string; url?: string }>;
      const validRuns = Array.isArray(runs)
        ? runs.filter((r): r is { databaseId: number; name?: string; url?: string } => typeof r?.databaseId === 'number').slice(0, MAX_FAILED_RUNS)
        : [];
      const perRunMax = Math.max(4_000, Math.floor(MAX_LOG_TAIL_BYTES / Math.max(1, validRuns.length)));
      const items: SourceControlCiLogItem[] = [];
      for (const run of validRuns) {
        let rawLog = '';
        try {
          const { stdout: logOut, stderr: logErr } = await execFn(
            'gh',
            ['run', 'view', String(run.databaseId), '--log-failed'],
            {
              cwd: params.cwd,
              env,
              timeout: CMD_TIMEOUT_MS,
              maxBuffer: MAX_CMD_BUFFER_BYTES,
              windowsHide: true,
            },
          );
          rawLog = logOut.trim() ? logOut : logErr;
        } catch (err) {
          rawLog = `Failed to load run logs: ${errorMessage(err)}`;
        }
        items.push({
          name: run.name?.trim() || `Run #${String(run.databaseId)}`,
          runId: String(run.databaseId),
          ...(run.url ? { url: run.url } : {}),
          status: 'failure',
          logTail: boundLogTail(rawLog, perRunMax),
        });
      }
      const formattedPrompt = buildCiLogsPrompt(branch, items);
      return {
        ok: true,
        provider: 'github',
        ...(branch ? { branch } : {}),
        items,
        ...(formattedPrompt ? { formattedPrompt } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        provider: 'github',
        ...(branch ? { branch } : {}),
        items: [],
        error: errorMessage(err),
      };
    }
  }

  if (forge.forge === 'gitlab' && forge.host && forge.ownerRepo) {
    const fetchLike = createFetch(params.httpProxy, params.fetchFn);
    const headers = gitlabHeaders(resolveGitLabTokenForHost(forge.host, params));
    const apiBase = gitlabProjectApiBase(forge.host, forge.ownerRepo);
    try {
      const refQuery = branch ? `&ref=${encodeURIComponent(branch)}` : '';
      const pipelinesRes = await fetchLike(
        `${apiBase}/pipelines?status=failed&per_page=3${refQuery}`,
        { headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) },
      );
      if (!pipelinesRes.ok) {
        throw new Error(`GitLab API HTTP ${String(pipelinesRes.status)} while listing failed pipelines`);
      }
      const pipelines = (await pipelinesRes.json()) as Array<{ id?: number; web_url?: string }>;
      const items: SourceControlCiLogItem[] = [];
      for (const pipeline of Array.isArray(pipelines) ? pipelines.slice(0, 2) : []) {
        if (typeof pipeline?.id !== 'number') continue;
        const jobsRes = await fetchLike(
          `${apiBase}/pipelines/${String(pipeline.id)}/jobs?scope[]=failed`,
          { headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) },
        );
        if (!jobsRes.ok) continue;
        const jobs = (await jobsRes.json()) as Array<{ id?: number; name?: string; status?: string; web_url?: string }>;
        for (const job of Array.isArray(jobs) ? jobs : []) {
          if (items.length >= MAX_FAILED_RUNS || typeof job?.id !== 'number') continue;
          let traceText = '';
          try {
            const traceRes = await fetchLike(`${apiBase}/jobs/${String(job.id)}/trace`, {
              headers,
              signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
            });
            if (traceRes.ok) {
              traceText = await traceRes.text();
            } else {
              traceText = `Failed to load job trace: HTTP ${String(traceRes.status)}`;
            }
          } catch (err) {
            traceText = `Failed to load job trace: ${errorMessage(err)}`;
          }
          items.push({
            name: job.name?.trim() || `Job #${String(job.id)}`,
            runId: String(job.id),
            ...(job.web_url || pipeline.web_url ? { url: job.web_url ?? pipeline.web_url } : {}),
            status: job.status ?? 'failed',
            logTail: boundLogTail(traceText, MAX_LOG_TAIL_BYTES),
          });
        }
      }
      const formattedPrompt = buildCiLogsPrompt(branch, items);
      return {
        ok: true,
        provider: 'gitlab',
        ...(branch ? { branch } : {}),
        items,
        ...(formattedPrompt ? { formattedPrompt } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        provider: 'gitlab',
        ...(branch ? { branch } : {}),
        items: [],
        error: errorMessage(err),
      };
    }
  }

  return {
    ok: false,
    ...(branch ? { branch } : {}),
    items: [],
    error: 'Unsupported or missing git remote forge (expected GitHub or GitLab).',
  };
}

/**
 * 拉取 PR / MR 的评审意见与行级 Diff 评论（GitHub `gh` 或 GitLab MR Discussions API）。
 */
export async function fetchPrReviewComments(params: {
  readonly cwd: string;
  readonly prNumber?: number;
  readonly httpProxy?: string;
  readonly gitlabToken?: string;
  readonly gitlabAllowedOrigin?: string;
  readonly gitlabBaseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly execFileFn?: ExecFileFn;
}): Promise<Omit<SourceControlPrReviewsResult, 'requestId'>> {
  const execFn = params.execFileFn ?? defaultExecFile;
  const env = processEnvWithProxy({}, params.httpProxy) as NodeJS.ProcessEnv;
  const forge = await detectRemoteForge(params.cwd, {
    execFileFn: execFn,
    ...(params.httpProxy ? { httpProxy: params.httpProxy } : {}),
  });

  if (forge.forge === 'github') {
    try {
      const viewArgs = [
        'pr',
        'view',
        ...(params.prNumber ? [String(params.prNumber)] : []),
        '--json',
        'number,title,url,reviews,comments',
      ];
      const { stdout: viewOut } = await execFn('gh', viewArgs, {
        cwd: params.cwd,
        env,
        timeout: CMD_TIMEOUT_MS,
        windowsHide: true,
      });
      const pr = JSON.parse(viewOut) as {
        number?: number;
        title?: string;
        url?: string;
        reviews?: Array<{
          id?: string;
          author?: { login?: string };
          body?: string;
          state?: string;
          submittedAt?: string;
        }>;
        comments?: Array<{
          id?: string;
          author?: { login?: string };
          body?: string;
          url?: string;
          createdAt?: string;
        }>;
      };
      const prNumber = typeof pr.number === 'number' ? pr.number : params.prNumber;
      const prUrl = typeof pr.url === 'string' ? pr.url : undefined;
      const comments: SourceControlPrReviewComment[] = [];

      for (const review of Array.isArray(pr.reviews) ? pr.reviews : []) {
        const body = review.body?.trim() ?? '';
        if (!body && review.state !== 'CHANGES_REQUESTED') continue;
        comments.push({
          id: review.id ?? `review-${String(comments.length + 1)}`,
          author: review.author?.login ?? 'reviewer',
          body: body || `Review state: ${review.state ?? 'COMMENTED'}`,
          ...(review.submittedAt ? { createdAt: review.submittedAt } : {}),
          kind: 'review',
        });
      }

      for (const comment of Array.isArray(pr.comments) ? pr.comments : []) {
        const body = comment.body?.trim() ?? '';
        if (!body) continue;
        comments.push({
          id: comment.id ?? `comment-${String(comments.length + 1)}`,
          author: comment.author?.login ?? 'commenter',
          body,
          ...(comment.url ? { url: comment.url } : {}),
          ...(comment.createdAt ? { createdAt: comment.createdAt } : {}),
          kind: 'comment',
        });
      }

      if (forge.ownerRepo && prNumber) {
        try {
          const { stdout: inlineOut } = await execFn(
            'gh',
            ['api', `repos/${forge.ownerRepo}/pulls/${String(prNumber)}/comments`],
            {
              cwd: params.cwd,
              env,
              timeout: CMD_TIMEOUT_MS,
              maxBuffer: MAX_CMD_BUFFER_BYTES,
              windowsHide: true,
            },
          );
          const inlineList = JSON.parse(inlineOut) as Array<{
            id?: number | string;
            user?: { login?: string };
            body?: string;
            path?: string;
            line?: number | null;
            original_line?: number | null;
            diff_hunk?: string;
            html_url?: string;
            created_at?: string;
          }>;
          for (const item of Array.isArray(inlineList) ? inlineList : []) {
            const body = item.body?.trim() ?? '';
            if (!body) continue;
            const line =
              typeof item.line === 'number'
                ? item.line
                : typeof item.original_line === 'number'
                  ? item.original_line
                  : undefined;
            comments.push({
              id: item.id !== undefined ? String(item.id) : `inline-${String(comments.length + 1)}`,
              author: item.user?.login ?? 'reviewer',
              body,
              ...(item.path ? { path: item.path } : {}),
              ...(line !== undefined ? { line } : {}),
              ...(item.diff_hunk ? { diffHunk: item.diff_hunk } : {}),
              ...(item.html_url ? { url: item.html_url } : {}),
              ...(item.created_at ? { createdAt: item.created_at } : {}),
              kind: 'inline',
            });
          }
        } catch {
          // 行级评论接口失败时仍保留主 PR 评论与评审总结
        }
      }

      const formattedPrompt = buildPrReviewsPrompt(prNumber, prUrl, pr.title, comments);
      return {
        ok: true,
        provider: 'github',
        ...(prNumber !== undefined ? { prNumber } : {}),
        ...(prUrl ? { prUrl } : {}),
        comments,
        ...(formattedPrompt ? { formattedPrompt } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        provider: 'github',
        ...(params.prNumber !== undefined ? { prNumber: params.prNumber } : {}),
        comments: [],
        error: errorMessage(err),
      };
    }
  }

  if (forge.forge === 'gitlab' && forge.host && forge.ownerRepo) {
    const fetchLike = createFetch(params.httpProxy, params.fetchFn);
    const headers = gitlabHeaders(resolveGitLabTokenForHost(forge.host, params));
    const apiBase = gitlabProjectApiBase(forge.host, forge.ownerRepo);
    try {
      let mrIid = params.prNumber;
      let mrTitle: string | undefined;
      let mrUrl: string | undefined;
      if (!mrIid) {
        const branch = await resolveCurrentBranch(params.cwd, undefined, execFn, params.httpProxy);
        if (!branch) {
          return {
            ok: false,
            provider: 'gitlab',
            comments: [],
            error: 'Could not determine current branch to find GitLab Merge Request.',
          };
        }
        const mrRes = await fetchLike(
          `${apiBase}/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}&per_page=1`,
          { headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) },
        );
        if (!mrRes.ok) {
          throw new Error(`GitLab API HTTP ${String(mrRes.status)} while finding Merge Request`);
        }
        const mrs = (await mrRes.json()) as Array<{ iid?: number; title?: string; web_url?: string }>;
        const first = Array.isArray(mrs) ? mrs[0] : undefined;
        if (!first?.iid) {
          return {
            ok: true,
            provider: 'gitlab',
            comments: [],
          };
        }
        mrIid = first.iid;
        mrTitle = first.title;
        mrUrl = first.web_url;
      }

      const discRes = await fetchLike(
        `${apiBase}/merge_requests/${String(mrIid)}/discussions?per_page=50`,
        { headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) },
      );
      if (!discRes.ok) {
        throw new Error(`GitLab API HTTP ${String(discRes.status)} while loading MR discussions`);
      }
      const discussions = (await discRes.json()) as Array<{
        notes?: Array<{
          id?: number | string;
          system?: boolean;
          body?: string;
          author?: { username?: string; name?: string };
          created_at?: string;
          position?: {
            new_path?: string;
            old_path?: string;
            new_line?: number | null;
            old_line?: number | null;
          } | null;
        }>;
      }>;
      const comments: SourceControlPrReviewComment[] = [];
      for (const discussion of Array.isArray(discussions) ? discussions : []) {
        for (const note of Array.isArray(discussion?.notes) ? discussion.notes : []) {
          if (note?.system) continue;
          const body = note?.body?.trim() ?? '';
          if (!body) continue;
          const path = note.position?.new_path ?? note.position?.old_path ?? undefined;
          const line =
            typeof note.position?.new_line === 'number'
              ? note.position.new_line
              : typeof note.position?.old_line === 'number'
                ? note.position.old_line
                : undefined;
          comments.push({
            id: note.id !== undefined ? String(note.id) : `gl-note-${String(comments.length + 1)}`,
            author: note.author?.username ?? note.author?.name ?? 'reviewer',
            body,
            ...(path ? { path } : {}),
            ...(line !== undefined ? { line } : {}),
            ...(note.created_at ? { createdAt: note.created_at } : {}),
            kind: path ? 'inline' : 'comment',
          });
        }
      }

      const formattedPrompt = buildPrReviewsPrompt(mrIid, mrUrl, mrTitle, comments);
      return {
        ok: true,
        provider: 'gitlab',
        prNumber: mrIid,
        ...(mrUrl ? { prUrl: mrUrl } : {}),
        comments,
        ...(formattedPrompt ? { formattedPrompt } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        provider: 'gitlab',
        ...(params.prNumber !== undefined ? { prNumber: params.prNumber } : {}),
        comments: [],
        error: errorMessage(err),
      };
    }
  }

  return {
    ok: false,
    ...(params.prNumber !== undefined ? { prNumber: params.prNumber } : {}),
    comments: [],
    error: 'Unsupported or missing git remote forge (expected GitHub or GitLab).',
  };
}

/**
 * 解析并拉取 Issue 或 PR/MR 元数据，生成推荐分支名与可直接发送给智能体的 Prompt。
 */
export async function fetchIssueOrPrContext(params: {
  readonly cwd: string;
  readonly reference: string;
  readonly httpProxy?: string;
  readonly gitlabToken?: string;
  readonly gitlabAllowedOrigin?: string;
  readonly gitlabBaseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly execFileFn?: ExecFileFn;
}): Promise<IssueOrPrContext> {
  const parsed = parseIssueOrPrReference(params.reference);
  if (!parsed) {
    throw new Error(`Invalid issue or PR reference: "${params.reference}"`);
  }

  const execFn = params.execFileFn ?? defaultExecFile;
  const env = processEnvWithProxy({}, params.httpProxy) as NodeJS.ProcessEnv;
  const detected =
    parsed.forge && parsed.host && parsed.ownerRepo
      ? { forge: parsed.forge, host: parsed.host, ownerRepo: parsed.ownerRepo }
      : await detectRemoteForge(params.cwd, {
          execFileFn: execFn,
          ...(params.httpProxy ? { httpProxy: params.httpProxy } : {}),
        });

  const forge = parsed.forge ?? detected.forge;
  const host = parsed.host ?? detected.host;
  const ownerRepo = parsed.ownerRepo ?? detected.ownerRepo;

  if (forge === 'github') {
    const repoArgs = parsed.ownerRepo
      ? ['--repo', parsed.host && parsed.host.toLowerCase() !== 'github.com' ? `${parsed.host}/${parsed.ownerRepo}` : parsed.ownerRepo]
      : [];

    const loadGhPr = async (): Promise<IssueOrPrContext> => {
      const { stdout } = await execFn(
        'gh',
        ['pr', 'view', String(parsed.number), ...repoArgs, '--json', 'number,title,body,url,headRefName'],
        { cwd: params.cwd, env, timeout: CMD_TIMEOUT_MS, windowsHide: true },
      );
      const data = JSON.parse(stdout) as {
        number?: number;
        title?: string;
        body?: string;
        url?: string;
        headRefName?: string;
      };
      const number = typeof data.number === 'number' ? data.number : parsed.number;
      const title = data.title?.trim() ?? `PR #${String(number)}`;
      const body = data.body ?? '';
      const headRefName = data.headRefName?.trim() || undefined;
      const url = data.url ?? parsed.url;
      const slug = slugifyBranchTitle(title);
      const suggestedBranch = headRefName ?? `pr/${String(number)}${slug ? `-${slug}` : ''}`;
      return {
        kind: 'pr',
        number,
        title,
        body,
        ...(url ? { url } : {}),
        suggestedBranch,
        ...(headRefName ? { headRefName } : {}),
        formattedPrompt: buildIssueOrPrPrompt({ kind: 'pr', number, title, body, ...(url ? { url } : {}), suggestedBranch }),
      };
    };

    const loadGhIssue = async (): Promise<IssueOrPrContext> => {
      const { stdout } = await execFn(
        'gh',
        ['issue', 'view', String(parsed.number), ...repoArgs, '--json', 'number,title,body,url'],
        { cwd: params.cwd, env, timeout: CMD_TIMEOUT_MS, windowsHide: true },
      );
      const data = JSON.parse(stdout) as {
        number?: number;
        title?: string;
        body?: string;
        url?: string;
      };
      const number = typeof data.number === 'number' ? data.number : parsed.number;
      const title = data.title?.trim() ?? `Issue #${String(number)}`;
      const body = data.body ?? '';
      const url = data.url ?? parsed.url;
      const slug = slugifyBranchTitle(title);
      const suggestedBranch = `issue/${String(number)}${slug ? `-${slug}` : ''}`;
      return {
        kind: 'issue',
        number,
        title,
        body,
        ...(url ? { url } : {}),
        suggestedBranch,
        formattedPrompt: buildIssueOrPrPrompt({ kind: 'issue', number, title, body, ...(url ? { url } : {}), suggestedBranch }),
      };
    };

    if (parsed.kind === 'pr') return loadGhPr();
    if (parsed.kind === 'issue') return loadGhIssue();
    try {
      return await loadGhPr();
    } catch {
      return loadGhIssue();
    }
  }

  if (forge === 'gitlab' && host && ownerRepo) {
    const fetchLike = createFetch(params.httpProxy, params.fetchFn);
    const headers = gitlabHeaders(resolveGitLabTokenForHost(host, params));
    const apiBase = gitlabProjectApiBase(host, ownerRepo);

    const loadGlMr = async (): Promise<IssueOrPrContext> => {
      const res = await fetchLike(`${apiBase}/merge_requests/${String(parsed.number)}`, {
        headers,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`GitLab API HTTP ${String(res.status)} while fetching MR !${String(parsed.number)}`);
      }
      const data = (await res.json()) as {
        iid?: number;
        title?: string;
        description?: string;
        web_url?: string;
        source_branch?: string;
      };
      const number = typeof data.iid === 'number' ? data.iid : parsed.number;
      const title = data.title?.trim() ?? `MR !${String(number)}`;
      const body = data.description ?? '';
      const headRefName = data.source_branch?.trim() || undefined;
      const url = data.web_url ?? parsed.url;
      const slug = slugifyBranchTitle(title);
      const suggestedBranch = headRefName ?? `pr/${String(number)}${slug ? `-${slug}` : ''}`;
      return {
        kind: 'pr',
        number,
        title,
        body,
        ...(url ? { url } : {}),
        suggestedBranch,
        ...(headRefName ? { headRefName } : {}),
        formattedPrompt: buildIssueOrPrPrompt({ kind: 'pr', number, title, body, ...(url ? { url } : {}), suggestedBranch }),
      };
    };

    const loadGlIssue = async (): Promise<IssueOrPrContext> => {
      const res = await fetchLike(`${apiBase}/issues/${String(parsed.number)}`, {
        headers,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`GitLab API HTTP ${String(res.status)} while fetching Issue #${String(parsed.number)}`);
      }
      const data = (await res.json()) as {
        iid?: number;
        title?: string;
        description?: string;
        web_url?: string;
      };
      const number = typeof data.iid === 'number' ? data.iid : parsed.number;
      const title = data.title?.trim() ?? `Issue #${String(number)}`;
      const body = data.description ?? '';
      const url = data.web_url ?? parsed.url;
      const slug = slugifyBranchTitle(title);
      const suggestedBranch = `issue/${String(number)}${slug ? `-${slug}` : ''}`;
      return {
        kind: 'issue',
        number,
        title,
        body,
        ...(url ? { url } : {}),
        suggestedBranch,
        formattedPrompt: buildIssueOrPrPrompt({ kind: 'issue', number, title, body, ...(url ? { url } : {}), suggestedBranch }),
      };
    };

    try {
      if (parsed.kind === 'pr') return await loadGlMr();
      if (parsed.kind === 'issue') return await loadGlIssue();
      try {
        return await loadGlIssue();
      } catch {
        return await loadGlMr();
      }
    } catch (err) {
      throw new Error(errorMessage(err), { cause: err });
    }
  }

  throw new Error('Unsupported or missing git remote forge (expected GitHub or GitLab).');
}
