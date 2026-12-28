import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildMobileDiffContent, buildMobileFileContent } from '../src/remote/mobileDiff.ts';
import {
  buildImageDiffData,
  computeMergeBase,
  parseNameStatusZ,
  readBranchCombinedDiff,
  readGitBinaryAtRef,
  resolveBaseRef,
} from '../src/sourceControl/gitBranchDiff.ts';
import { readGitStatus } from '../src/sourceControl/gitStatus.ts';
import {
  boundLogTail,
  detectRemoteForge,
  fetchFailingCiLogs,
  fetchIssueOrPrContext,
  fetchPrReviewComments,
  parseIssueOrPrReference,
  stripAnsi,
  type ExecFileFn,
} from '../src/sourceControl/prWorkflowService.ts';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

// 1x1 红色 PNG 与 1x1 蓝色 PNG
const PNG_V1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_V2 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkWPjfDwAEfQHz9Q0h8gAAAABJRU5ErkJggg==',
  'base64',
);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { windowsHide: true });
  return stdout.trim();
}

async function makeRepo(defaultBranch = 'main'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'hd-branch-diff-'));
  tempDirs.push(dir);
  await git(dir, ['init', '-q', '-b', defaultBranch]);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await git(dir, ['config', 'user.name', 'Test']);
  await writeFile(join(dir, 'base.txt'), 'line1\nline2\n', 'utf8');
  await writeFile(join(dir, 'keep.txt'), 'same\n', 'utf8');
  await writeFile(join(dir, 'remove-me.txt'), 'bye\n', 'utf8');
  await writeFile(join(dir, 'logo.png'), PNG_V1);
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-qm', 'initial commit']);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('gitBranchDiff', () => {
  it('parseNameStatusZ 正确解析修改、新增、删除与重命名', () => {
    const map = parseNameStatusZ('M\0a.ts\0A\0b.ts\0D\0c.ts\0R100\0old.ts\0new.ts\0U\0conflict.ts\0');
    expect([...map.entries()]).toEqual([
      ['a.ts', 'modified'],
      ['b.ts', 'added'],
      ['c.ts', 'deleted'],
      ['new.ts', 'renamed'],
      ['conflict.ts', 'conflicted'],
    ]);
  });

  it('resolveBaseRef 与 computeMergeBase 支持显式基线、默认分支回退及分叉提交计算', async () => {
    const dir = await makeRepo('main');
    const baseCommit = await git(dir, ['rev-parse', 'HEAD']);

    await git(dir, ['checkout', '-qb', 'develop']);
    await writeFile(join(dir, 'dev.txt'), 'dev\n', 'utf8');
    await git(dir, ['add', 'dev.txt']);
    await git(dir, ['commit', '-qm', 'dev commit']);

    // main 分支往前推进，制造分叉
    await git(dir, ['checkout', '-q', 'main']);
    await writeFile(join(dir, 'main-only.txt'), 'main\n', 'utf8');
    await git(dir, ['add', 'main-only.txt']);
    await git(dir, ['commit', '-qm', 'main advance']);

    await git(dir, ['checkout', '-qb', 'feat/demo', 'develop']);

    const defaultResolved = await resolveBaseRef(dir);
    expect(defaultResolved?.baseRef).toBe('main');
    expect(defaultResolved?.availableBaseRefs).toEqual(expect.arrayContaining(['main', 'develop', 'feat/demo']));

    const preferredResolved = await resolveBaseRef(dir, 'develop');
    expect(preferredResolved?.baseRef).toBe('develop');

    const mergeBaseMain = await computeMergeBase(dir, 'main');
    expect(mergeBaseMain).toBe(baseCommit);
    expect(await computeMergeBase(dir, 'non-existent-ref')).toBeUndefined();
  });

  it('readBranchCombinedDiff 汇总已提交、已暂存、未暂存与未跟踪文件并接入 readGitStatus', async () => {
    const dir = await makeRepo('main');
    const baseCommit = await git(dir, ['rev-parse', 'HEAD']);

    await git(dir, ['checkout', '-qb', 'feat/combined']);
    // 已提交改动
    await writeFile(join(dir, 'committed.txt'), 'a\nb\n', 'utf8');
    await git(dir, ['add', 'committed.txt']);
    await git(dir, ['commit', '-qm', 'add committed']);

    // 已暂存改动
    await writeFile(join(dir, 'staged.txt'), 'staged line\n', 'utf8');
    await git(dir, ['add', 'staged.txt']);

    // 未暂存改动 + 删除
    await writeFile(join(dir, 'base.txt'), 'line1\nline2\nline3\n', 'utf8');
    await unlink(join(dir, 'remove-me.txt'));

    // 未跟踪文件
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src/untracked.ts'), 'export const x = 1;\n', 'utf8');

    const branchDiff = await readBranchCombinedDiff(dir, 'main');
    expect(branchDiff).toBeDefined();
    expect(branchDiff!.baseRef).toBe('main');
    expect(branchDiff!.mergeBase).toBe(baseCommit);
    expect(branchDiff!.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'committed.txt', status: 'added', staged: false, additions: 2, deletions: 0 }),
        expect.objectContaining({ path: 'staged.txt', status: 'added', staged: true, additions: 1, deletions: 0 }),
        expect.objectContaining({ path: 'base.txt', status: 'modified', staged: false, additions: 1, deletions: 0 }),
        expect.objectContaining({ path: 'remove-me.txt', status: 'deleted', staged: false, additions: 0, deletions: 1 }),
        expect.objectContaining({ path: 'src/untracked.ts', status: 'untracked', staged: false }),
      ]),
    );
    expect(branchDiff!.additions).toBe(4);
    expect(branchDiff!.deletions).toBe(1);

    const workingStatus = await readGitStatus(dir, { checkGh: false });
    expect(workingStatus.diffMode).toBeUndefined();
    expect(workingStatus.branchDiff).toBeUndefined();

    const branchStatus = await readGitStatus(dir, { checkGh: false, diffMode: 'branch', baseRef: 'main' });
    expect(branchStatus.diffMode).toBe('branch');
    expect(branchStatus.branchDiff?.mergeBase).toBe(baseCommit);
    expect(branchStatus.branchDiff?.files.length).toBe(branchDiff!.files.length);
  });

  it('readGitBinaryAtRef 与 buildImageDiffData 支持 PNG/SVG 对比、新增与删除图片并拦截路径穿越', async () => {
    const dir = await makeRepo('main');
    await git(dir, ['checkout', '-qb', 'feat/images']);

    // 修改已跟踪图片并提交到分支，随后再修改工作区图片
    await writeFile(join(dir, 'logo.png'), PNG_V2);
    await git(dir, ['add', 'logo.png']);
    await git(dir, ['commit', '-qm', 'update logo']);

    // 新增未跟踪 SVG
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"></svg>';
    await writeFile(join(dir, 'icon.svg'), svg, 'utf8');

    const headImg = await readGitBinaryAtRef(dir, 'logo.png', 'main');
    expect(headImg).toEqual({
      mimeType: 'image/png',
      dataUrl: `data:image/png;base64,${PNG_V1.toString('base64')}`,
    });
    expect(await readGitBinaryAtRef(dir, 'base.txt', 'main')).toBeUndefined();
    expect(await readGitBinaryAtRef(dir, '../escape.png', 'main')).toBeUndefined();

    const branchImgDiff = await buildImageDiffData({
      root: dir,
      relPath: 'logo.png',
      baseRef: 'main',
      diffMode: 'branch',
    });
    expect(branchImgDiff).toEqual({
      beforeMediaMimeType: 'image/png',
      beforeMediaDataUrl: `data:image/png;base64,${PNG_V1.toString('base64')}`,
      mediaMimeType: 'image/png',
      mediaDataUrl: `data:image/png;base64,${PNG_V2.toString('base64')}`,
    });

    const addedSvgDiff = await buildImageDiffData({ root: dir, relPath: 'icon.svg' });
    expect(addedSvgDiff).toEqual({
      mediaMimeType: 'image/svg+xml',
      mediaDataUrl: `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`,
    });

    // 删除图片仅保留 beforeMediaDataUrl
    await unlink(join(dir, 'logo.png'));
    const deletedImgDiff = await buildImageDiffData({
      root: dir,
      relPath: 'logo.png',
      baseRef: 'main',
      diffMode: 'branch',
    });
    expect(deletedImgDiff).toEqual({
      beforeMediaMimeType: 'image/png',
      beforeMediaDataUrl: `data:image/png;base64,${PNG_V1.toString('base64')}`,
    });

    // mobileDiff.ts 兼容仅含 beforeMediaDataUrl 的删除图片
    const filePayload = buildMobileFileContent('logo.png', undefined, 'missing', {
      ...deletedImgDiff,
      diffMode: 'branch',
      baseRef: 'main',
    });
    expect(filePayload.kind).toBe('file');
    expect(filePayload.beforeMediaDataUrl).toBe(deletedImgDiff?.beforeMediaDataUrl);
    expect(filePayload.diffMode).toBe('branch');
    expect(filePayload.baseRef).toBe('main');

    const diffPayload = await buildMobileDiffContent(
      { kind: 'contents', path: join(dir, 'logo.png'), before: '', created: false, scope: 'session' },
      async () => '',
      { ...branchImgDiff, diffMode: 'branch', baseRef: 'main', sourceControlPath: 'logo.png', staged: false },
    );
    expect(diffPayload.kind).toBe('file');
    expect(diffPayload.beforeMediaDataUrl).toBe(branchImgDiff?.beforeMediaDataUrl);
    expect(diffPayload.mediaDataUrl).toBe(branchImgDiff?.mediaDataUrl);
    expect(diffPayload.sourceControlPath).toBe('logo.png');
    expect(diffPayload.staged).toBe(false);
  });
});

describe('prWorkflowService helpers', () => {
  it('parseIssueOrPrReference 解析编号、GitHub 与 GitLab URL（含嵌套 group）并拒绝非法输入', () => {
    expect(parseIssueOrPrReference('#123')).toEqual({ number: 123 });
    expect(parseIssueOrPrReference('45')).toEqual({ number: 45 });
    expect(parseIssueOrPrReference('https://github.com/acme/halo/issues/77')).toEqual({
      kind: 'issue',
      number: 77,
      forge: 'github',
      host: 'github.com',
      ownerRepo: 'acme/halo',
      url: 'https://github.com/acme/halo/issues/77',
    });
    expect(parseIssueOrPrReference('https://github.com/acme/halo/pull/88')).toEqual({
      kind: 'pr',
      number: 88,
      forge: 'github',
      host: 'github.com',
      ownerRepo: 'acme/halo',
      url: 'https://github.com/acme/halo/pull/88',
    });
    expect(parseIssueOrPrReference('https://gitlab.corp.io/team/sub/project/-/merge_requests/19')).toEqual({
      kind: 'pr',
      number: 19,
      forge: 'gitlab',
      host: 'gitlab.corp.io',
      ownerRepo: 'team/sub/project',
      url: 'https://gitlab.corp.io/team/sub/project/-/merge_requests/19',
    });
    expect(parseIssueOrPrReference('https://gitlab.com/org/repo/-/issues/5')).toEqual({
      kind: 'issue',
      number: 5,
      forge: 'gitlab',
      host: 'gitlab.com',
      ownerRepo: 'org/repo',
      url: 'https://gitlab.com/org/repo/-/issues/5',
    });

    expect(parseIssueOrPrReference('0')).toBeUndefined();
    expect(parseIssueOrPrReference('-3')).toBeUndefined();
    expect(parseIssueOrPrReference('not-a-ref')).toBeUndefined();
    expect(parseIssueOrPrReference('https://github.com/acme/halo/blob/main/README.md')).toBeUndefined();
  });

  it('stripAnsi 与 boundLogTail 去除 ANSI 转义并按 UTF-8 边界截断尾部', () => {
    expect(stripAnsi('\u001b[31mError\u001b[0m: failed')).toBe('Error: failed');
    const longChinese = '测试日志行\n'.repeat(20);
    const bounded = boundLogTail(longChinese, 50);
    expect(bounded.startsWith('...(truncated)...\n')).toBe(true);
    expect(bounded.includes('\uFFFD')).toBe(false);
  });

  it('detectRemoteForge 识别 GitHub / GitLab SSH 与 HTTPS 地址', async () => {
    const makeExec = (url: string): ExecFileFn => async () => ({ stdout: `${url}\n`, stderr: '' });
    expect(await detectRemoteForge('/repo', { execFileFn: makeExec('git@github.com:acme/halo.git') })).toEqual({
      forge: 'github',
      host: 'github.com',
      ownerRepo: 'acme/halo',
      remoteUrl: 'git@github.com:acme/halo.git',
    });
    expect(
      await detectRemoteForge('/repo', { execFileFn: makeExec('https://gitlab.company.io/group/sub/app.git') }),
    ).toEqual({
      forge: 'gitlab',
      host: 'gitlab.company.io',
      ownerRepo: 'group/sub/app',
      remoteUrl: 'https://gitlab.company.io/group/sub/app.git',
    });
    expect(await detectRemoteForge('/repo', { execFileFn: makeExec('https://bitbucket.org/a/b.git') })).toMatchObject({
      forge: 'unknown',
    });
  });
});

describe('fetchFailingCiLogs', () => {
  it('GitHub 分支拉取失败 run 日志并注入代理环境变量', async () => {
    const calls: Array<{ file: string; args: readonly string[]; envProxy?: string }> = [];
    const execFileFn: ExecFileFn = async (file, args, options) => {
      calls.push({ file, args, envProxy: options.env?.HTTPS_PROXY });
      if (file === 'git' && args.includes('get-url')) {
        return { stdout: 'https://github.com/acme/halo.git\n', stderr: '' };
      }
      if (file === 'gh' && args[0] === 'run' && args[1] === 'list') {
        return {
          stdout: JSON.stringify([{ databaseId: 901, name: 'CI / test', url: 'https://github.com/acme/halo/actions/runs/901' }]),
          stderr: '',
        };
      }
      if (file === 'gh' && args[0] === 'run' && args[1] === 'view') {
        return {
          stdout: '\u001b[31mFAIL\u001b[0m src/app.test.ts: expected 1 to be 2\n',
          stderr: '',
        };
      }
      throw new Error(`Unexpected command: ${file} ${args.join(' ')}`);
    };

    const result = await fetchFailingCiLogs({
      cwd: '/repo',
      branch: 'feat/ci',
      httpProxy: 'http://127.0.0.1:7890',
      execFileFn,
    });

    expect(result.ok).toBe(true);
    expect(result.provider).toBe('github');
    expect(result.branch).toBe('feat/ci');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.logTail).toBe('FAIL src/app.test.ts: expected 1 to be 2\n');
    expect(result.formattedPrompt).toContain('CI / test');
    expect(result.formattedPrompt).toContain('expected 1 to be 2');
    expect(calls.some((c) => c.file === 'gh' && c.envProxy === 'http://127.0.0.1:7890')).toBe(true);
  });

  it('GitLab 通过 Pipelines API 拉取失败 Job trace 并带 PRIVATE-TOKEN', async () => {
    const execFileFn: ExecFileFn = async (file, args) => {
      if (file === 'git' && args.includes('get-url')) {
        return { stdout: 'git@gitlab.corp.io:team/app.git\n', stderr: '' };
      }
      return { stdout: 'feat/gl\n', stderr: '' };
    };
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      expect(headers.get('PRIVATE-TOKEN')).toBe('glpat-secret');
      if (url.includes('/pipelines?')) {
        return new Response(JSON.stringify([{ id: 55, web_url: 'https://gitlab.corp.io/team/app/-/pipelines/55' }]), { status: 200 });
      }
      if (url.includes('/pipelines/55/jobs')) {
        return new Response(
          JSON.stringify([{ id: 777, name: 'unit-tests', status: 'failed', web_url: 'https://gitlab.corp.io/team/app/-/jobs/777' }]),
          { status: 200 },
        );
      }
      if (url.includes('/jobs/777/trace')) {
        return new Response('\u001b[31mAssertionError: boom\u001b[0m\n', { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const result = await fetchFailingCiLogs({
      cwd: '/repo',
      branch: 'feat/gl',
      gitlabToken: 'glpat-secret',
      gitlabBaseUrl: 'https://gitlab.corp.io',
      execFileFn,
      fetchFn,
    });

    expect(result.ok).toBe(true);
    expect(result.provider).toBe('gitlab');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.name).toBe('unit-tests');
    expect(result.items[0]?.logTail).toContain('AssertionError: boom');
    expect(result.formattedPrompt).toContain('unit-tests');
  });

  it('GitLab 网络失败时通过 describeFetchError 展开 cause 详情', async () => {
    const execFileFn: ExecFileFn = async () => ({ stdout: 'https://gitlab.com/org/repo.git\n', stderr: '' });
    const fetchFn = vi.fn(async () => {
      const err = new Error('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
      throw err;
    }) as unknown as typeof fetch;

    const result = await fetchFailingCiLogs({
      cwd: '/repo',
      branch: 'main',
      execFileFn,
      fetchFn,
    });
    expect(result.ok).toBe(false);
    expect(result.provider).toBe('gitlab');
    expect(result.error).toContain('ECONNREFUSED');
  });
});

describe('fetchPrReviewComments', () => {
  it('GitHub 合并 reviews、普通 comments 与行级 inline diff comments', async () => {
    const execFileFn: ExecFileFn = async (file, args) => {
      if (file === 'git' && args.includes('get-url')) {
        return { stdout: 'https://github.com/acme/halo.git\n', stderr: '' };
      }
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            number: 12,
            title: 'Refactor auth',
            url: 'https://github.com/acme/halo/pull/12',
            reviews: [{ id: 'r1', author: { login: 'alice' }, body: 'Please split helper', state: 'CHANGES_REQUESTED' }],
            comments: [{ id: 'c1', author: { login: 'bob' }, body: 'LGTM after nit fixes' }],
          }),
          stderr: '',
        };
      }
      if (file === 'gh' && args[0] === 'api') {
        return {
          stdout: JSON.stringify([
            {
              id: 301,
              user: { login: 'alice' },
              body: 'Handle empty token',
              path: 'src/auth.ts',
              line: 42,
              diff_hunk: '@@ -40,3 +40,5 @@\n+const token = getToken();',
              html_url: 'https://github.com/acme/halo/pull/12#discussion_r301',
            },
          ]),
          stderr: '',
        };
      }
      throw new Error(`Unexpected: ${file} ${args.join(' ')}`);
    };

    const result = await fetchPrReviewComments({ cwd: '/repo', execFileFn });
    expect(result.ok).toBe(true);
    expect(result.provider).toBe('github');
    expect(result.prNumber).toBe(12);
    expect(result.comments).toHaveLength(3);
    expect(result.comments[2]).toMatchObject({
      kind: 'inline',
      path: 'src/auth.ts',
      line: 42,
      author: 'alice',
    });
    expect(result.formattedPrompt).toContain('src/auth.ts:42');
    expect(result.formattedPrompt).toContain('Handle empty token');
  });

  it('GitLab 拉取 MR discussions 并过滤 system notes', async () => {
    const execFileFn: ExecFileFn = async (file, args) => {
      if (file === 'git' && args.includes('get-url')) {
        return { stdout: 'https://gitlab.com/org/repo.git\n', stderr: '' };
      }
      return { stdout: 'feat/mr\n', stderr: '' };
    };
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/merge_requests?')) {
        return new Response(
          JSON.stringify([{ iid: 9, title: 'Add cache', web_url: 'https://gitlab.com/org/repo/-/merge_requests/9' }]),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify([
          {
            notes: [
              { id: 1, system: true, body: 'changed title', author: { username: 'bot' } },
              {
                id: 2,
                system: false,
                body: 'Use Map instead of plain object',
                author: { username: 'reviewer' },
                position: { new_path: 'src/cache.ts', new_line: 18 },
              },
            ],
          },
        ]),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const result = await fetchPrReviewComments({ cwd: '/repo', execFileFn, fetchFn });
    expect(result.ok).toBe(true);
    expect(result.provider).toBe('gitlab');
    expect(result.prNumber).toBe(9);
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0]).toMatchObject({
      kind: 'inline',
      path: 'src/cache.ts',
      line: 18,
      body: 'Use Map instead of plain object',
    });
  });
});

describe('fetchIssueOrPrContext', () => {
  it('GitHub #42 在 PR 不存在时回退为 Issue 并生成推荐分支名', async () => {
    const execFileFn: ExecFileFn = async (file, args) => {
      if (file === 'git' && args.includes('get-url')) {
        return { stdout: 'https://github.com/acme/halo.git\n', stderr: '' };
      }
      if (file === 'gh' && args[0] === 'pr') {
        throw new Error('no pull request found');
      }
      if (file === 'gh' && args[0] === 'issue') {
        return {
          stdout: JSON.stringify({
            number: 42,
            title: 'Fix Login Redirect Bug!',
            body: 'Redirect loops on /callback',
            url: 'https://github.com/acme/halo/issues/42',
          }),
          stderr: '',
        };
      }
      throw new Error(`Unexpected: ${file} ${args.join(' ')}`);
    };

    const ctx = await fetchIssueOrPrContext({ cwd: '/repo', reference: '#42', execFileFn });
    expect(ctx.kind).toBe('issue');
    expect(ctx.number).toBe(42);
    expect(ctx.suggestedBranch).toBe('issue/42-fix-login-redirect-bug');
    expect(ctx.formattedPrompt).toContain('Redirect loops on /callback');
  });

  it('GitHub PR URL 优先使用 headRefName 并传 --repo', async () => {
    let seenArgs: readonly string[] = [];
    const execFileFn: ExecFileFn = async (_file, args) => {
      seenArgs = args;
      return {
        stdout: JSON.stringify({
          number: 88,
          title: 'Add dark mode',
          body: 'Implements theme toggle',
          url: 'https://github.com/other/repo/pull/88',
          headRefName: 'feat/dark-mode',
        }),
        stderr: '',
      };
    };

    const ctx = await fetchIssueOrPrContext({
      cwd: '/repo',
      reference: 'https://github.com/other/repo/pull/88',
      execFileFn,
    });
    expect(seenArgs).toContain('--repo');
    expect(seenArgs).toContain('other/repo');
    expect(ctx.kind).toBe('pr');
    expect(ctx.suggestedBranch).toBe('feat/dark-mode');
    expect(ctx.headRefName).toBe('feat/dark-mode');
  });

  it('GitLab MR URL 拉取 source_branch 并生成上下文 Prompt', async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          iid: 19,
          title: 'Migrate DB',
          description: 'Moves to schema v2',
          web_url: 'https://gitlab.corp.io/team/sub/proj/-/merge_requests/19',
          source_branch: 'chore/db-v2',
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const ctx = await fetchIssueOrPrContext({
      cwd: '/repo',
      reference: 'https://gitlab.corp.io/team/sub/proj/-/merge_requests/19',
      gitlabToken: 'tok',
      fetchFn,
    });
    expect(ctx.kind).toBe('pr');
    expect(ctx.number).toBe(19);
    expect(ctx.suggestedBranch).toBe('chore/db-v2');
    expect(ctx.formattedPrompt).toContain('Moves to schema v2');
  });

  it('非法引用抛出明确错误', async () => {
    await expect(fetchIssueOrPrContext({ cwd: '/repo', reference: 'invalid' })).rejects.toThrow(/Invalid issue or PR/iu);
  });

  it('readGitBinaryAtRef 拒绝以 - 开头的 ref 参数', async () => {
    expect(await readGitBinaryAtRef('/repo', 'logo.png', '--output=/tmp/evil')).toBeUndefined();
    expect(await readGitBinaryAtRef('/repo', 'logo.png', 'HEAD\n--stat')).toBeUndefined();
  });

  it('fetchIssueOrPrContext 仅在目标 origin 与 gitlabBaseUrl 一致时附带 PRIVATE-TOKEN', async () => {
    const seenHeaders: Record<string, string>[] = [];
    const fetchFn = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      seenHeaders.push({ ...(init?.headers as Record<string, string>) });
      return new Response(
        JSON.stringify({ iid: 5, title: 'T', description: 'D', web_url: 'https://gitlab.corp.io/a/b/-/issues/5' }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    await fetchIssueOrPrContext({
      cwd: '/repo',
      reference: 'https://gitlab.corp.io/a/b/-/issues/5',
      gitlabToken: 'tok-secret',
      gitlabBaseUrl: 'https://gitlab.example.com',
      fetchFn,
    });
    expect(seenHeaders[0]?.['PRIVATE-TOKEN']).toBeUndefined();

    await fetchIssueOrPrContext({
      cwd: '/repo',
      reference: 'https://gitlab.corp.io/a/b/-/issues/5',
      gitlabToken: 'tok-secret',
      gitlabBaseUrl: 'https://gitlab.corp.io',
      fetchFn,
    });
    expect(seenHeaders[1]?.['PRIVATE-TOKEN']).toBe('tok-secret');
  });
});
