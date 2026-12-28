/**
 * 源码控制只读状态（HD-09 / Git 模块重构）：
 * 读取工作区的 Git 分支、上下游领先/落后数、远程分支、标签、贮藏、进行中操作（merge/rebase/cherry-pick/revert）
 * 以及未提交改动与增删行数统计。不依赖 vscode API，便于单元测试。
 */
import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  SourceControlActionResult,
  SourceControlBranchView,
  SourceControlDiffMode,
  SourceControlFileStatus,
  SourceControlFileView,
  SourceControlGhStatus,
  SourceControlInProgressOp,
  SourceControlPrChecks,
  SourceControlPrStatus,
  SourceControlStashView,
  SourceControlState,
} from '@harness-deck/shared';
import { processEnvWithProxy } from '../backend/host.ts';
import { readBranchCombinedDiff } from './gitBranchDiff.ts';
import { parseStashList } from './gitStash.ts';

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 10_000;
const GH_TIMEOUT_MS = 3_000;
const GH_STATUS_CACHE_TTL_MS = 60_000;
const MAX_FILES = 500;
const MAX_TAGS = 100;
const REF_SEP = '\x1f';

const ghStatusCache = new Map<string, { readonly value: SourceControlGhStatus; readonly expiresAt: number }>();

export function clearGhStatusCache(): void {
  ghStatusCache.clear();
}

async function git(
  args: readonly string[],
  cwd: string,
  timeoutMs = TIMEOUT_MS,
  httpProxy?: string,
): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, '-c', 'core.quotepath=false', ...args], {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    ...(httpProxy !== undefined ? { env: processEnvWithProxy({}, httpProxy) as NodeJS.ProcessEnv } : {}),
  });
  return stdout;
}

/** 供 `gitWrite.ts` / `gitLog.ts` / `gitStash.ts` 复用的命令执行器。 */
export const runGit = git;
export { readBranchCombinedDiff };

function statusOf(x: string, y: string): SourceControlFileStatus | undefined {
  if (x === '?' && y === '?') return 'untracked';
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) return 'conflicted';
  const code = y !== ' ' ? y : x;
  switch (code) {
    case 'A':
    case 'C':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'M':
    case 'T':
      return 'modified';
    default:
      return code === ' ' ? undefined : 'modified';
  }
}

/** 解析 `git status --porcelain=v1 -z`。重命名/复制会多出一个旧路径 token。 */
export function parsePorcelainZ(stdout: string): SourceControlFileView[] {
  const tokens = stdout.split('\0');
  const files: SourceControlFileView[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const record = tokens[i];
    if (!record || record.length < 4) continue;
    const x = record[0] ?? ' ';
    const y = record[1] ?? ' ';
    const path = record.slice(3);
    if (!path) continue;
    const status = statusOf(x, y);
    if (!status) continue;
    if (x === 'R' || x === 'C') i += 1; // 跳过旧路径
    files.push({
      path,
      status,
      staged: x !== ' ' && x !== '?' && x !== '!',
    });
  }
  return files;
}

/** 解析 `git diff --numstat`：`新增\t删除\t路径`；二进制文件是 `-\t-\t路径`。 */
export function parseNumstat(stdout: string): Map<string, { additions: number; deletions: number }> {
  const result = new Map<string, { additions: number; deletions: number }>();
  for (const line of stdout.split('\n')) {
    const [added, deleted, ...rest] = line.split('\t');
    const path = rest.join('\t').trim();
    if (!path || added === undefined || deleted === undefined) continue;
    const additions = Number.parseInt(added, 10);
    const deletions = Number.parseInt(deleted, 10);
    if (!Number.isFinite(additions) || !Number.isFinite(deletions)) continue;
    const current = result.get(path) ?? { additions: 0, deletions: 0 };
    current.additions += additions;
    current.deletions += deletions;
    result.set(path, current);
  }
  return result;
}

/** 解析 `git diff --numstat -z`：重命名/复制时记录格式为 `新增\t删除\t\0旧路径\0新路径\0`，含中文/空格不转义。 */
export function parseNumstatZ(stdout: string): Map<string, { additions: number; deletions: number }> {
  const result = new Map<string, { additions: number; deletions: number }>();
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const firstTab = token.indexOf('\t');
    const secondTab = firstTab >= 0 ? token.indexOf('\t', firstTab + 1) : -1;
    if (firstTab < 0 || secondTab < 0) continue;
    const added = token.slice(0, firstTab);
    const deleted = token.slice(firstTab + 1, secondTab);
    let path = token.slice(secondTab + 1);
    if (!path) {
      // 重命名/复制：下一个 token 是旧路径，再下一个是新路径
      path = tokens[i + 2] ?? '';
      i += 2;
    }
    if (!path) continue;
    const additions = Number.parseInt(added, 10);
    const deletions = Number.parseInt(deleted, 10);
    if (!Number.isFinite(additions) || !Number.isFinite(deletions)) continue;
    const current = result.get(path) ?? { additions: 0, deletions: 0 };
    current.additions += additions;
    current.deletions += deletions;
    result.set(path, current);
  }
  return result;
}

/** 只读探测 GitHub CLI（gh）是否已安装并登录；不弹浏览器、不保存 token。带 60s TTL 缓存避免频繁拉起 gh。 */
export async function detectGhStatus(cwd: string, httpProxy?: string): Promise<SourceControlGhStatus> {
  const cacheKey = `${resolve(cwd)}\0${httpProxy ?? ''}`;
  const now = Date.now();
  const cached = ghStatusCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  let result: SourceControlGhStatus;
  try {
    await execFileAsync('gh', ['auth', 'status'], {
      cwd,
      env: processEnvWithProxy({}, httpProxy) as NodeJS.ProcessEnv,
      timeout: GH_TIMEOUT_MS,
      maxBuffer: 512 * 1024,
      windowsHide: true,
    });
    result = { installed: true, authenticated: true };
  } catch (error) {
    const missing = Boolean(error && typeof error === 'object' && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT');
    if (missing) {
      result = { installed: false, authenticated: false };
    } else {
      result = { installed: true, authenticated: false, detail: messageOf(error) };
    }
  }
  ghStatusCache.set(cacheKey, { value: result, expiresAt: now + GH_STATUS_CACHE_TTL_MS });
  return result;
}

/** 列出当前仓库本地分支列表（P0-2）。 */
export async function listLocalBranches(cwd: string): Promise<string[]> {
  try {
    const out = await git(['branch', '--format=%(refname:short)'], cwd);
    return out
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function parseTrackCounts(track: string): { readonly ahead?: number; readonly behind?: number } {
  const aheadMatch = /ahead\s+(\d+)/iu.exec(track);
  const behindMatch = /behind\s+(\d+)/iu.exec(track);
  const ahead = aheadMatch ? Number.parseInt(aheadMatch[1]!, 10) : undefined;
  const behind = behindMatch ? Number.parseInt(behindMatch[1]!, 10) : undefined;
  return {
    ...(ahead !== undefined && Number.isFinite(ahead) ? { ahead } : {}),
    ...(behind !== undefined && Number.isFinite(behind) ? { behind } : {}),
  };
}

/** 读取本地分支、远程分支与标签的完整元数据（IDEA 风格分支面板）。合并为单次 `for-each-ref` 子进程。 */
export async function listBranchDetails(cwd: string): Promise<{
  readonly local: readonly SourceControlBranchView[];
  readonly remote: readonly SourceControlBranchView[];
  readonly tags: readonly SourceControlBranchView[];
}> {
  const format = [
    '%(refname)',
    '%(refname:short)',
    '%(HEAD)',
    '%(upstream:short)',
    '%(upstream:track)',
    '%(objectname:short)',
    '%(committerdate:unix)',
    '%(creatordate:unix)',
    '%(contents:subject)',
  ].join(REF_SEP);

  const rawOut = await git(
    ['for-each-ref', '--sort=-committerdate', `--format=${format}`, 'refs/heads', 'refs/remotes', 'refs/tags'],
    cwd,
  ).catch(() => '');

  const local: SourceControlBranchView[] = [];
  const remote: SourceControlBranchView[] = [];
  const rawTags: { readonly view: SourceControlBranchView; readonly sortTs: number }[] = [];

  for (const line of rawOut.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const fields = line.split(REF_SEP);
    const fullRef = fields[0]?.trim() ?? '';
    const name = fields[1]?.trim() ?? '';
    if (!fullRef || !name) continue;

    if (fullRef.startsWith('refs/tags/')) {
      const lastCommitHash = fields[5]?.trim() || undefined;
      const creatorTs = Number.parseInt(fields[7]?.trim() ?? '', 10);
      const committerTs = Number.parseInt(fields[6]?.trim() ?? '', 10);
      const tsSec = Number.isFinite(creatorTs) && creatorTs > 0 ? creatorTs : committerTs;
      const lastCommitDate = Number.isFinite(tsSec) && tsSec > 0 ? tsSec * 1000 : undefined;
      const lastCommitSubject = fields.slice(8).join(REF_SEP).trim() || undefined;
      rawTags.push({
        sortTs: Number.isFinite(tsSec) ? tsSec : 0,
        view: {
          name,
          kind: 'tag',
          ...(lastCommitHash ? { lastCommitHash } : {}),
          ...(lastCommitSubject ? { lastCommitSubject } : {}),
          ...(lastCommitDate !== undefined ? { lastCommitDate } : {}),
        },
      });
      continue;
    }

    const kind: 'local' | 'remote' | undefined = fullRef.startsWith('refs/heads/')
      ? 'local'
      : fullRef.startsWith('refs/remotes/')
        ? 'remote'
        : undefined;
    if (!kind) continue;
    if (kind === 'remote' && (name.endsWith('/HEAD') || !name.includes('/'))) continue;

    const current = fields[2]?.trim() === '*';
    const upstream = fields[3]?.trim() || undefined;
    const track = parseTrackCounts(fields[4] ?? '');
    const lastCommitHash = fields[5]?.trim() || undefined;
    const tsSec = Number.parseInt(fields[6]?.trim() ?? '', 10);
    const lastCommitDate = Number.isFinite(tsSec) && tsSec > 0 ? tsSec * 1000 : undefined;
    const lastCommitSubject = fields.slice(8).join(REF_SEP).trim() || undefined;
    const view: SourceControlBranchView = {
      name,
      kind,
      ...(current ? { current: true } : {}),
      ...(upstream ? { upstream } : {}),
      ...(track.ahead !== undefined ? { ahead: track.ahead } : {}),
      ...(track.behind !== undefined ? { behind: track.behind } : {}),
      ...(lastCommitHash ? { lastCommitHash } : {}),
      ...(lastCommitSubject ? { lastCommitSubject } : {}),
      ...(lastCommitDate !== undefined ? { lastCommitDate } : {}),
    };
    if (kind === 'local') local.push(view);
    else remote.push(view);
  }

  rawTags.sort((a, b) => b.sortTs - a.sortTs);
  const tags = rawTags.slice(0, MAX_TAGS).map((entry) => entry.view);

  return { local, remote, tags };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** 检测仓库是否处于进行中的合并 / 变基 / 拣选 / 回滚状态（兼容 git worktree）。 */
export async function detectInProgressOp(
  cwd: string,
  precomputedGitDir?: string,
): Promise<SourceControlInProgressOp | undefined> {
  try {
    const gitDirRaw = (precomputedGitDir ?? (await git(['rev-parse', '--git-dir'], cwd))).trim();
    if (!gitDirRaw) return undefined;
    const gitDir = resolve(cwd, gitDirRaw);
    if ((await exists(resolve(gitDir, 'rebase-merge'))) || (await exists(resolve(gitDir, 'rebase-apply')))) {
      return 'rebase';
    }
    if (await exists(resolve(gitDir, 'MERGE_HEAD'))) return 'merge';
    if (await exists(resolve(gitDir, 'CHERRY_PICK_HEAD'))) return 'cherry-pick';
    if (await exists(resolve(gitDir, 'REVERT_HEAD'))) return 'revert';
  } catch {
    // ignore
  }
  return undefined;
}

/** 解析 `gh pr view --json ...` 的输出为 PR 状态与 CI checks 摘要（P1-7）。 */
export function parseGhPrViewJson(raw: string): SourceControlPrStatus | undefined {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    const number = typeof data.number === 'number' ? data.number : undefined;
    const title = typeof data.title === 'string' ? data.title : undefined;
    const url = typeof data.url === 'string' ? data.url : undefined;
    const state = data.state === 'OPEN' || data.state === 'MERGED' || data.state === 'CLOSED' ? data.state : undefined;
    if (!number || !title || !url || !state) return undefined;
    let checks: SourceControlPrChecks | undefined;
    if (Array.isArray(data.statusCheckRollup) && data.statusCheckRollup.length > 0) {
      let passed = 0;
      let failed = 0;
      let pending = 0;
      for (const item of data.statusCheckRollup) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const conclusion = String(rec.conclusion ?? rec.state ?? '').toUpperCase();
        const status = String(rec.status ?? '').toUpperCase();
        if (conclusion === 'SUCCESS' || conclusion === 'NEUTRAL' || conclusion === 'SKIPPED') {
          passed += 1;
        } else if (
          conclusion === 'FAILURE' ||
          conclusion === 'ERROR' ||
          conclusion === 'TIMED_OUT' ||
          conclusion === 'CANCELLED' ||
          conclusion === 'ACTION_REQUIRED'
        ) {
          failed += 1;
        } else if (status === 'IN_PROGRESS' || status === 'QUEUED' || status === 'PENDING' || !conclusion) {
          pending += 1;
        } else {
          passed += 1;
        }
      }
      checks = { total: passed + failed + pending, passed, failed, pending };
    }
    return {
      number,
      title,
      url,
      state,
      ...(typeof data.mergeStateStatus === 'string' && data.mergeStateStatus ? { mergeStateStatus: data.mergeStateStatus } : {}),
      ...(typeof data.reviewDecision === 'string' && data.reviewDecision ? { reviewDecision: data.reviewDecision } : {}),
      ...(checks ? { checks } : {}),
    };
  } catch {
    return undefined;
  }
}

/** 读取当前分支关联的 PR 状态；未登录 gh 或无 PR 时静默返回 undefined（P1-7）。 */
export async function readCurrentPrStatus(cwd: string, httpProxy?: string): Promise<SourceControlPrStatus | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'gh',
      ['pr', 'view', '--json', 'number,title,url,state,mergeStateStatus,reviewDecision,statusCheckRollup'],
      {
        cwd,
        env: processEnvWithProxy({}, httpProxy) as NodeJS.ProcessEnv,
        timeout: GH_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
    );
    return parseGhPrViewJson(stdout);
  } catch {
    return undefined;
  }
}

/** 读取某个文件在指定引用（`HEAD` / index `''` / 提交哈希 / `stash@{n}`）中的文本内容；不存在时返回 undefined。 */
export async function readGitFileAtRef(root: string, relPath: string, ref = 'HEAD'): Promise<string | undefined> {
  if (ref.startsWith('-') || /[\0\r\n]/u.test(ref)) return undefined;
  const normalized = relPath.replace(/\\/gu, '/');
  try {
    return await git(['show', `${ref}:${normalized}`], root);
  } catch {
    return undefined;
  }
}

function messageOf(error: unknown): string {
  if (error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string' && error.stderr.trim()) {
    return error.stderr.trim().split('\n')[0] ?? 'git failed';
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * 读取一个目录的 Git 状态。非 Git 仓库返回 `available: false`，不当作错误。
 */
export async function readGitStatus(
  cwd: string,
  options?: {
    readonly lastAction?: SourceControlActionResult;
    readonly checkGh?: boolean;
    readonly diffMode?: SourceControlDiffMode;
    readonly baseRef?: string;
    readonly httpProxy?: string;
  },
): Promise<SourceControlState> {
  const updatedAt = Date.now();
  let root: string;
  let gitDir: string | undefined;
  try {
    const revOut = await git(['rev-parse', '--show-toplevel', '--git-dir'], cwd);
    const lines = revOut.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
    root = lines[0] ?? '';
    gitDir = lines[1];
    if (!root) throw new Error('not a git repository');
  } catch (error) {
    const missing = error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
    return {
      available: false,
      files: [],
      additions: 0,
      deletions: 0,
      ...(options?.lastAction ? { lastAction: options.lastAction } : {}),
      updatedAt,
      ...(missing ? { error: 'git not found' } : {}),
    };
  }

  try {
    const [
      statusOut,
      stagedStats,
      unstagedStats,
      branchOut,
      upstreamOut,
      aheadBehindOut,
      branchSets,
      stashOut,
      inProgressOp,
      lastCommitMsgOut,
      remoteOut,
      gh,
    ] = await Promise.all([
      git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], root),
      git(['diff', '--cached', '--numstat', '-z'], root).catch(() => ''),
      git(['diff', '--numstat', '-z'], root).catch(() => ''),
      git(['rev-parse', '--abbrev-ref', 'HEAD'], root)
        .catch(() => git(['symbolic-ref', '--short', 'HEAD'], root))
        .catch(() => ''),
      git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], root).catch(() => ''),
      git(['rev-list', '--left-right', '--count', 'HEAD...@{u}'], root).catch(() => ''),
      listBranchDetails(root),
      git(['stash', 'list', '--format=%gd\x1f%ct\x1f%gs'], root).catch(() => ''),
      detectInProgressOp(root, gitDir),
      git(['log', '-1', '--pretty=%B'], root).catch(() => ''),
      git(['remote', 'get-url', 'origin'], root).catch(() => ''),
      options?.checkGh === false ? Promise.resolve(undefined) : detectGhStatus(root, options?.httpProxy),
    ]);
    const [pr, branchDiff] = await Promise.all([
      gh?.authenticated ? readCurrentPrStatus(root, options?.httpProxy) : Promise.resolve(undefined),
      options?.diffMode === 'branch'
        ? readBranchCombinedDiff(root, options.baseRef, {
            local: branchSets.local.map((b) => b.name),
            remote: branchSets.remote.map((b) => b.name),
          }).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    const stats = new Map<string, { additions: number; deletions: number }>();
    for (const source of [stagedStats, unstagedStats]) {
      for (const [path, value] of parseNumstatZ(source)) {
        const current = stats.get(path) ?? { additions: 0, deletions: 0 };
        current.additions += value.additions;
        current.deletions += value.deletions;
        stats.set(path, current);
      }
    }

    const allFiles = parsePorcelainZ(statusOut).map((file) => {
      const stat = stats.get(file.path);
      return {
        ...file,
        ...(stat ? { additions: stat.additions, deletions: stat.deletions } : {}),
      };
    });
    allFiles.sort((a, b) => {
      if (a.status === 'conflicted' && b.status !== 'conflicted') return -1;
      if (b.status === 'conflicted' && a.status !== 'conflicted') return 1;
      if (a.staged !== b.staged) return a.staged ? -1 : 1;
      return a.path.localeCompare(b.path);
    });

    const files = allFiles.slice(0, MAX_FILES);
    const additions = allFiles.reduce((sum, file) => sum + (file.additions ?? 0), 0);
    const deletions = allFiles.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
    const branch = branchOut.trim();
    const upstream = upstreamOut.trim() || undefined;
    const remote = remoteOut.trim();
    let ahead: number | undefined;
    let behind: number | undefined;
    const abMatch = /^\s*(\d+)\s+(\d+)\s*$/u.exec(aheadBehindOut);
    if (abMatch) {
      ahead = Number.parseInt(abMatch[1]!, 10);
      behind = Number.parseInt(abMatch[2]!, 10);
    }

    const branches = branchSets.local.map((b) => b.name);
    const remoteBranches = branchSets.remote.map((b) => b.name);
    const tags = branchSets.tags.map((t) => t.name);
    const branchDetails: SourceControlBranchView[] = [...branchSets.local, ...branchSets.remote, ...branchSets.tags];
    const stashes: SourceControlStashView[] = parseStashList(stashOut);
    const lastCommitMessage = lastCommitMsgOut.trim() || undefined;

    return {
      available: true,
      root,
      ...(branch ? { branch } : {}),
      ...(upstream ? { upstream } : {}),
      ...(ahead !== undefined ? { ahead } : {}),
      ...(behind !== undefined ? { behind } : {}),
      ...(branches.length > 0 ? { branches } : {}),
      ...(remoteBranches.length > 0 ? { remoteBranches } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(branchDetails.length > 0 ? { branchDetails } : {}),
      ...(stashes.length > 0 ? { stashes } : {}),
      ...(inProgressOp ? { inProgressOp } : {}),
      ...(lastCommitMessage ? { lastCommitMessage } : {}),
      ...(remote ? { remote } : {}),
      files,
      additions,
      deletions,
      ...(allFiles.length > MAX_FILES ? { truncated: true } : {}),
      ...(options?.diffMode ? { diffMode: options.diffMode } : {}),
      ...(branchDiff ? { branchDiff } : {}),
      ...(gh ? { gh } : {}),
      ...(pr ? { pr } : {}),
      ...(options?.lastAction ? { lastAction: options.lastAction } : {}),
      updatedAt,
    };
  } catch (error) {
    return {
      available: true,
      root,
      files: [],
      additions: 0,
      deletions: 0,
      ...(options?.lastAction ? { lastAction: options.lastAction } : {}),
      updatedAt,
      error: messageOf(error),
    };
  }
}
