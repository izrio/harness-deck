import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GitWorkspaceWatcher,
  parseGitHeadContent,
  readGitHeadSnapshot,
  resolveGitDirs,
  type GitChangeEvent,
} from '../src/sourceControl/gitWatcher.ts';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { windowsHide: true });
  return stdout.trim();
}

async function makeRepo(initialBranch = 'main'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'hd-gitwatch-'));
  tempDirs.push(dir);
  await git(dir, ['init', '-q', '-b', initialBranch]).catch(async () => {
    await git(dir, ['init', '-q']);
    await git(dir, ['checkout', '-q', '-b', initialBranch]);
  });
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await git(dir, ['config', 'user.name', 'Test']);
  await writeFile(join(dir, 'README.md'), 'hello\n', 'utf8');
  await git(dir, ['add', 'README.md']);
  await git(dir, ['commit', '-qm', 'init']);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('parseGitHeadContent', () => {
  it('解析常规分支、多级斜杠分支与分离头指针', () => {
    expect(parseGitHeadContent('ref: refs/heads/main\n')).toBe('main');
    expect(parseGitHeadContent('ref: refs/heads/feat/branch-sync\n')).toBe('feat/branch-sync');
    expect(parseGitHeadContent('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678\n')).toBe('HEAD');
    expect(parseGitHeadContent('')).toBeUndefined();
    expect(parseGitHeadContent('   \n')).toBeUndefined();
  });
});

describe('GitWorkspaceWatcher 实时分支监听', () => {
  it('外部连续切换分支与分离头指针时实时回调（原子重命名 HEAD 后不丢监听）', async () => {
    const repo = await makeRepo('main');
    const events: GitChangeEvent[] = [];
    const watcher = new GitWorkspaceWatcher({
      onChange: (ev) => events.push(ev),
      isActive: () => true,
      debounceMs: 40,
      pollIntervalMs: 0,
    });

    try {
      watcher.setWorkspace(repo);
      await watcher.waitUntilReady();
      const dirs = await resolveGitDirs(repo);
      expect(dirs).toBeDefined();
      const snap = await readGitHeadSnapshot(dirs!.gitDir);
      expect(snap?.branch).toBe('main');

      // 第一次外部切分支
      await git(repo, ['checkout', '-q', '-b', 'feat/live-sync']);
      await vi.waitFor(
        () => {
          expect(events.some((e) => e.reason === 'head' && e.branch === 'feat/live-sync')).toBe(true);
        },
        { timeout: 3_000 },
      );

      // 第二次切回 main（验证 Git 原子重命名 HEAD.lock -> HEAD 后目录监听依然生效）
      events.length = 0;
      await git(repo, ['checkout', '-q', 'main']);
      await vi.waitFor(
        () => {
          expect(events.some((e) => e.reason === 'head' && e.branch === 'main')).toBe(true);
        },
        { timeout: 3_000 },
      );

      // 分离头指针
      events.length = 0;
      await git(repo, ['checkout', '-q', '--detach', 'HEAD']);
      await vi.waitFor(
        () => {
          expect(events.some((e) => e.reason === 'head' && e.branch === 'HEAD')).toBe(true);
        },
        { timeout: 3_000 },
      );
    } finally {
      watcher.dispose();
    }
  });

  it('支持独立 Git worktree：只响应当前 worktree 的分支变化，不与主仓库串台', async () => {
    const mainRepo = await makeRepo('main');
    const wtDir = join(await mkdtemp(join(tmpdir(), 'hd-wt-')), 'work');
    tempDirs.push(join(wtDir, '..'));
    await git(mainRepo, ['worktree', 'add', '-q', '-b', 'wt/one', wtDir]);

    const events: GitChangeEvent[] = [];
    const watcher = new GitWorkspaceWatcher({
      onChange: (ev) => events.push(ev),
      isActive: () => true,
      debounceMs: 40,
      pollIntervalMs: 0,
    });

    try {
      watcher.setWorkspace(wtDir);
      await watcher.waitUntilReady();

      // 在 worktree 中切换分支
      await git(wtDir, ['checkout', '-q', '-b', 'wt/two']);
      await vi.waitFor(
        () => {
          expect(events.some((e) => e.reason === 'head' && e.branch === 'wt/two')).toBe(true);
        },
        { timeout: 3_000 },
      );
    } finally {
      watcher.dispose();
    }
  });

  it('兜底 checkNow 与非 Git 目录初始化为仓库（repo-appeared）时正确触发同步', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hd-nogit-'));
    tempDirs.push(dir);
    const events: GitChangeEvent[] = [];
    const watcher = new GitWorkspaceWatcher({
      onChange: (ev) => events.push(ev),
      isActive: () => true,
      debounceMs: 30,
      pollIntervalMs: 0,
    });

    try {
      watcher.setWorkspace(dir);
      await watcher.waitUntilReady();
      expect(await watcher.checkNow()).toBe(false);
      expect(events).toHaveLength(0);

      // 稍后用户在该目录执行 git init
      await git(dir, ['init', '-q', '-b', 'develop']).catch(async () => {
        await git(dir, ['init', '-q']);
        await git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/develop']);
      });

      const changed = await watcher.checkNow();
      expect(changed).toBe(true);
      expect(events.some((e) => e.reason === 'repo-appeared' && e.branch === 'develop')).toBe(true);
    } finally {
      watcher.dispose();
    }
  });
});
