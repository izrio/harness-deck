import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { KeyValueStore } from '../src/host/HostPlatform.ts';
import {
  DEFAULT_PORT_OFFSET_STEP,
  WORKTREE_PORT_OFFSETS_KEY,
  WorktreeDirtyError,
  allocateWorktreePortOffset,
  buildWorktreeEnv,
  createProjectWorktree,
  getWorktreePortOffset,
  listGitWorktrees,
  listWorktreePortOffsets,
  parseGitWorktreeListPorcelain,
  parseProjectConfigs,
  releaseWorktreePortOffset,
  removeProjectWorktree,
  updateProjectConfigsMap,
} from '../src/projects/ProjectService.ts';
import {
  loadRepoWorktreeConfig,
  mergeWorktreeConfigs,
  parseSimpleYaml,
} from '../src/projects/worktreeConfigParser.ts';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function createMemoryStore(): KeyValueStore {
  const data = new Map<string, unknown>();
  return {
    get<T>(key: string): T | undefined {
      return data.get(key) as T | undefined;
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) data.delete(key);
      else data.set(key, value);
    },
  };
}

async function initTempGitRepo(prefix = 'hd-wtcfg-'): Promise<{ readonly base: string; readonly repo: string }> {
  const base = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(base);
  const repo = join(base, 'repo');
  await mkdir(repo, { recursive: true });
  await execFileAsync('git', ['init'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  await writeFile(join(repo, 'README.md'), '# Demo\n');
  await execFileAsync('git', ['add', 'README.md'], { cwd: repo });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });
  return { base, repo };
}

describe('parseSimpleYaml', () => {
  it('解析注释、引号、标量、块序列、流式数组/对象与嵌套映射', () => {
    const yaml = `
# 顶层注释
name: "halo # keep hash" # 行内注释
single: 'it''s ok'
enabled: true
disabled: false
count: 42
ratio: 3.5
emptyVal: null
tildeVal: ~
copyFiles: [.env, "config/local.json"]
scripts:
  setup:
    - pnpm install
    - pnpm build
defaultTabs:
  - kind: terminal
    title: Dev
    command: "pnpm dev"
  - { kind: browser, url: "http://localhost:3000/#app" }
`;
    expect(parseSimpleYaml(yaml)).toEqual({
      name: 'halo # keep hash',
      single: "it's ok",
      enabled: true,
      disabled: false,
      count: 42,
      ratio: 3.5,
      emptyVal: null,
      tildeVal: null,
      copyFiles: ['.env', 'config/local.json'],
      scripts: {
        setup: ['pnpm install', 'pnpm build'],
      },
      defaultTabs: [
        { kind: 'terminal', title: 'Dev', command: 'pnpm dev' },
        { kind: 'browser', url: 'http://localhost:3000/#app' },
      ],
    });
  });

  it('解析多行 literal (|) 和 folded (>) 标量及 chomping 修饰符', () => {
    const yaml = `
literal: |
  line one
  line two
stripped: |-
  alpha
  beta
folded: >
  hello
  world

  second para
`;
    const parsed = parseSimpleYaml(yaml) as Record<string, string>;
    expect(parsed.literal).toBe('line one\nline two\n');
    expect(parsed.stripped).toBe('alpha\nbeta');
    expect(parsed.folded).toBe('hello world\nsecond para\n');
  });

  it('解析带空值键的序列项映射并拒绝 Tab 缩进', () => {
    const yaml = `
items:
  - title:
    command: echo ok
  - nested:
      a: 1
    command: echo two
`;
    expect(parseSimpleYaml(yaml)).toEqual({
      items: [
        { title: null, command: 'echo ok' },
        { nested: { a: 1 }, command: 'echo two' },
      ],
    });

    expect(() => parseSimpleYaml('root:\n\tchild: 1\n')).toThrow(/Tab indentation/u);
  });
});

describe('loadRepoWorktreeConfig & mergeWorktreeConfigs', () => {
  it('按优先级 .halo/worktree.yaml > halo.yaml > orca.yaml 加载', async () => {
    const base = await mkdtemp(join(tmpdir(), 'hd-wt-prec-'));
    tempDirs.push(base);

    expect(await loadRepoWorktreeConfig(base)).toBeUndefined();

    await writeFile(join(base, 'orca.yaml'), 'setup_script: echo orca\n');
    let summary = await loadRepoWorktreeConfig(base);
    expect(summary?.sourceFile).toBe('orca.yaml');
    expect(summary?.config.setupCommands).toEqual(['echo orca']);

    await writeFile(join(base, 'halo.yaml'), 'setupCommands:\n  - echo halo\n');
    summary = await loadRepoWorktreeConfig(base);
    expect(summary?.sourceFile).toBe('halo.yaml');
    expect(summary?.config.setupCommands).toEqual(['echo halo']);

    await mkdir(join(base, '.halo'), { recursive: true });
    await writeFile(join(base, '.halo/worktree.yaml'), 'setupCommands:\n  - echo nested\n');
    summary = await loadRepoWorktreeConfig(base);
    expect(summary?.sourceFile).toBe('.halo/worktree.yaml');
    expect(summary?.config.setupCommands).toEqual(['echo nested']);
  });

  it('完整兼容 orca.yaml 字段映射（含 scripts.* 与多行脚本）', async () => {
    const base = await mkdtemp(join(tmpdir(), 'hd-wt-orca-'));
    tempDirs.push(base);

    await writeFile(
      join(base, 'orca.yaml'),
      `
copy_files:
  - .env.local
setup_script: |
  pnpm install
  pnpm build
scripts:
  archive: echo cleanup
  verify:
    - pnpm test
default_tabs:
  - kind: terminal
    title: Server
    command: pnpm dev
setup_agent_startup_policy: parallel
port_offset_step: 50
`,
    );

    const summary = await loadRepoWorktreeConfig(base);
    expect(summary?.sourceFile).toBe('orca.yaml');
    expect(summary?.error).toBeUndefined();
    expect(summary?.config).toEqual({
      copyFiles: ['.env.local'],
      setupCommands: ['pnpm install\npnpm build'],
      verifyCommands: ['pnpm test'],
      archiveCommands: ['echo cleanup'],
      setupAgentStartupPolicy: 'parallel',
      portOffsetStep: 50,
      defaultTabs: [{ kind: 'terminal', title: 'Server', command: 'pnpm dev' }],
    });
  });

  it('解析 .worktreeinclude（注释、!negation、glob、越界防护与软链逃逸拦截）', async () => {
    const base = await mkdtemp(join(tmpdir(), 'hd-wt-inc-'));
    tempDirs.push(base);
    const repo = join(base, 'repo');
    const outside = join(base, 'outside.txt');
    await mkdir(join(repo, 'apps/web'), { recursive: true });
    await writeFile(outside, 'secret');
    await writeFile(join(repo, '.env'), 'A=1');
    await writeFile(join(repo, '.env.local'), 'B=2');
    await writeFile(join(repo, '.env.example'), 'C=3');
    await writeFile(join(repo, 'apps/web/.env.local'), 'D=4');
    await writeFile(join(repo, 'escape.env'), 'should stay');
    await symlink(outside, join(repo, 'link.env')).catch(() => undefined);

    await writeFile(
      join(repo, 'halo.yaml'),
      'copyFiles:\n  - .env\n  - .custom\n',
    );
    await writeFile(
      join(repo, '.worktreeinclude'),
      `
# Include env files except example
.env*
**/.env.local
!.env.example
link.env
../outside.txt
`,
    );

    const summary = await loadRepoWorktreeConfig(repo);
    expect(summary?.hasWorktreeInclude).toBe(true);
    expect(summary?.sourceFile).toBe('halo.yaml');
    expect(summary?.config.copyFiles).toContain('.env');
    expect(summary?.config.copyFiles).toContain('.custom');
    expect(summary?.config.copyFiles).toContain('.env.local');
    expect(summary?.config.copyFiles).toContain('apps/web/.env.local');
    expect(summary?.config.copyFiles).not.toContain('.env.example');
    expect(summary?.config.copyFiles).not.toContain('../outside.txt');
    expect(summary?.config.copyFiles).not.toContain('link.env');
  });

  it('YAML 语法错误时返回 error 字段而不抛出异常', async () => {
    const base = await mkdtemp(join(tmpdir(), 'hd-wt-err-'));
    tempDirs.push(base);
    await writeFile(join(base, 'halo.yaml'), 'copyFiles: [unterminated\n');
    await writeFile(join(base, '.worktreeinclude'), '.env\n');
    await writeFile(join(base, '.env'), 'X=1');

    const summary = await loadRepoWorktreeConfig(base);
    expect(summary?.sourceFile).toBe('halo.yaml');
    expect(summary?.hasWorktreeInclude).toBe(true);
    expect(summary?.error).toMatch(/Unterminated flow sequence/u);
    expect(summary?.config.copyFiles).toEqual(['.env']);
  });

  it('按去重并集（repo 在前、local 在后）和标量覆盖策略合并配置', () => {
    const merged = mergeWorktreeConfigs(
      {
        copyFiles: ['.env', '.env.local'],
        setupCommands: ['pnpm install'],
        verifyCommands: ['pnpm test'],
        archiveCommands: ['echo repo-archive'],
        setupAgentStartupPolicy: 'wait-for-setup',
        portOffsetStep: 100,
        defaultTabs: [{ kind: 'terminal', title: 'Repo' }],
      },
      {
        copyFiles: ['.env.local', 'local.json'],
        setupCommands: ['pnpm install', 'pnpm build'],
        verifyCommands: ['pnpm typecheck'],
        archiveCommands: ['echo local-archive'],
        setupAgentStartupPolicy: 'parallel',
        portOffsetStep: 250,
      },
    );

    expect(merged).toEqual({
      copyFiles: ['.env', '.env.local', 'local.json'],
      setupCommands: ['pnpm install', 'pnpm build'],
      verifyCommands: ['pnpm test', 'pnpm typecheck'],
      archiveCommands: ['echo repo-archive', 'echo local-archive'],
      setupAgentStartupPolicy: 'parallel',
      portOffsetStep: 250,
      defaultTabs: [{ kind: 'terminal', title: 'Repo' }],
    });
  });
});

describe('ProjectService extensions', () => {
  it('parseProjectConfigs 与 updateProjectConfigsMap 保留全部新增字段', () => {
    const parsed = parseProjectConfigs({
      '/repo/a': {
        copyFiles: ['.env'],
        setupCommands: ['pnpm i'],
        verifyCommands: ['pnpm test'],
        archiveCommands: [' echo clean ', 'echo clean'],
        setupAgentStartupPolicy: 'parallel',
        portOffsetStep: 50,
        defaultTabs: [{ kind: 'terminal', title: 'Dev', command: 'pnpm dev' }],
      },
    });
    expect(parsed['/repo/a']).toEqual({
      copyFiles: ['.env'],
      setupCommands: ['pnpm i'],
      verifyCommands: ['pnpm test'],
      archiveCommands: ['echo clean'],
      setupAgentStartupPolicy: 'parallel',
      portOffsetStep: 50,
      defaultTabs: [{ kind: 'terminal', title: 'Dev', command: 'pnpm dev' }],
    });

    // 仅保留 archiveCommands 时不应删除条目
    const archiveOnly = updateProjectConfigsMap(parsed, '/repo/a', {
      copyFiles: [],
      setupCommands: [],
      verifyCommands: [],
      archiveCommands: ['echo bye'],
    });
    expect(archiveOnly['/repo/a']).toEqual({
      copyFiles: [],
      setupCommands: [],
      verifyCommands: [],
      archiveCommands: ['echo bye'],
    });

    // 全部字段清空时删除条目
    const cleared = updateProjectConfigsMap(archiveOnly, '/repo/a', {
      copyFiles: [],
      setupCommands: [],
      verifyCommands: [],
    });
    expect(cleared['/repo/a']).toBeUndefined();
  });

  it('确定性分配、幂等查询并复用释放后的端口偏移槽位', async () => {
    const store = createMemoryStore();
    expect(DEFAULT_PORT_OFFSET_STEP).toBe(100);
    expect(await allocateWorktreePortOffset(store, '/repo-wt1')).toBe(100);
    expect(await allocateWorktreePortOffset(store, '/repo-wt1')).toBe(100);
    expect(await allocateWorktreePortOffset(store, '/repo-wt2')).toBe(200);
    expect(await allocateWorktreePortOffset(store, '/repo-wt3')).toBe(300);
    expect(getWorktreePortOffset(store, '/repo-wt2/')).toBe(200);

    expect(await releaseWorktreePortOffset(store, '/repo-wt2')).toBe(true);
    expect(await releaseWorktreePortOffset(store, '/repo-wt2')).toBe(false);
    expect(getWorktreePortOffset(store, '/repo-wt2')).toBeUndefined();

    // 复用空闲的 200 槽位
    expect(await allocateWorktreePortOffset(store, '/repo-wt4')).toBe(200);
    expect(listWorktreePortOffsets(store)).toEqual({
      '/repo-wt1': 100,
      '/repo-wt3': 300,
      '/repo-wt4': 200,
    });
    expect(store.get(WORKTREE_PORT_OFFSETS_KEY)).toBeDefined();
  });

  it('buildWorktreeEnv 注入 HALO_*、ORCA_* 别名与代理环境变量', () => {
    const env = buildWorktreeEnv({
      mainRepoPath: '/repo',
      worktreePath: '/repo-wt',
      branch: 'feat/demo',
      portOffset: 200,
      httpProxy: 'http://127.0.0.1:7890',
    });
    expect(env.HALO_ROOT_PATH).toBe('/repo');
    expect(env.HALO_WORKTREE_PATH).toBe('/repo-wt');
    expect(env.HALO_WORKTREE_BRANCH).toBe('feat/demo');
    expect(env.HALO_PORT_OFFSET).toBe('200');
    expect(env.ORCA_ROOT_PATH).toBe('/repo');
    expect(env.ORCA_WORKTREE_PATH).toBe('/repo-wt');
    expect(env.HTTP_PROXY).toBeTruthy();
    expect(env.HTTPS_PROXY).toBeTruthy();
  });

  it('解析 git worktree list --porcelain（主仓库、分支、detached 与 bare）', () => {
    const parsed = parseGitWorktreeListPorcelain([
      'worktree /tmp/repo',
      'HEAD 1111111',
      'branch refs/heads/main',
      '',
      'worktree /tmp/repo-wt1',
      'HEAD 2222222',
      'branch refs/heads/feat/abc',
      '',
      'worktree /tmp/repo-detached',
      'HEAD 3333333',
      'detached',
      '',
      'worktree /tmp/repo.git',
      'bare',
    ].join('\n'));

    expect(parsed).toEqual([
      { path: '/tmp/repo', head: '1111111', branch: 'main', bare: false, main: true },
      { path: '/tmp/repo-wt1', head: '2222222', branch: 'feat/abc', bare: false, main: false },
      { path: '/tmp/repo-detached', head: '3333333', bare: false, detached: true, main: false },
      { path: '/tmp/repo.git', bare: true, main: false },
    ]);
  });

  it('createProjectWorktree 注入环境变量并支持 parallel 后台运行 setupPromise', async () => {
    const { repo } = await initTempGitRepo('hd-wt-env-');
    const dumpScript =
      'node -e "const fs=require(\'fs\');setTimeout(()=>fs.writeFileSync(\'env.json\',JSON.stringify({root:process.env.HALO_ROOT_PATH,wt:process.env.HALO_WORKTREE_PATH,branch:process.env.HALO_WORKTREE_BRANCH,offset:process.env.HALO_PORT_OFFSET,orcaRoot:process.env.ORCA_ROOT_PATH,orcaWt:process.env.ORCA_WORKTREE_PATH})),150)"';

    const res = await createProjectWorktree({
      repoPath: repo,
      branch: 'feat/env-test',
      portOffset: 300,
      startupPolicy: 'parallel',
      config: {
        copyFiles: [],
        setupCommands: [dumpScript],
        verifyCommands: [],
      },
    });

    expect(res.setupPromise).toBeDefined();
    await res.setupPromise;

    const envDump = JSON.parse(await readFile(join(res.worktreePath, 'env.json'), 'utf8')) as Record<string, string>;
    expect(envDump).toEqual({
      root: repo,
      wt: res.worktreePath,
      branch: 'feat/env-test',
      offset: '300',
      orcaRoot: repo,
      orcaWt: res.worktreePath,
    });

    const listed = await listGitWorktrees(repo);
    expect(listed).toHaveLength(2);
    expect(listed[0]?.main).toBe(true);
    expect(listed[1]?.branch).toBe('feat/env-test');
  });

  it('removeProjectWorktree 拦截脏工作区/未合并提交，并支持归档钩子与 force 移除', async () => {
    const { base, repo } = await initTempGitRepo('hd-wt-rm-');
    const archiveLog = join(base, 'archive.json');

    const created = await createProjectWorktree({
      repoPath: repo,
      branch: 'feat/clean-remove',
      config: { copyFiles: [], setupCommands: [], verifyCommands: [] },
    });

    // 1. 有未提交改动时拦截并抛出 WorktreeDirtyError (dirty)
    await writeFile(join(created.worktreePath, 'dirty.txt'), 'uncommitted');
    await expect(removeProjectWorktree({ worktreePath: created.worktreePath })).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(WorktreeDirtyError);
      const dirtyErr = err as WorktreeDirtyError;
      expect(dirtyErr.code).toBe('WORKTREE_DIRTY');
      expect(dirtyErr.reason).toBe('dirty');
      expect(dirtyErr.dirtyFilesCount).toBe(1);
      expect(dirtyErr.unmergedCommitsCount).toBe(0);
      return true;
    });

    // 2. 提交后变为未合并提交 (unmerged)
    await execFileAsync('git', ['add', 'dirty.txt'], { cwd: created.worktreePath });
    await execFileAsync('git', ['commit', '-m', 'unmerged commit'], { cwd: created.worktreePath });
    await expect(removeProjectWorktree({ worktreePath: created.worktreePath })).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(WorktreeDirtyError);
      const dirtyErr = err as WorktreeDirtyError;
      expect(dirtyErr.reason).toBe('unmerged');
      expect(dirtyErr.dirtyFilesCount).toBe(0);
      expect(dirtyErr.unmergedCommitsCount).toBe(1);
      return true;
    });

    // 3. 既脏又未合并 (both)，且 onBeforeRemove 绝不能在脏检查失败时被调用
    await writeFile(join(created.worktreePath, 'extra.txt'), 'more dirty');
    let beforeRemoveCalls = 0;
    await expect(
      removeProjectWorktree({
        worktreePath: created.worktreePath,
        onBeforeRemove: () => {
          beforeRemoveCalls += 1;
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(WorktreeDirtyError);
      const dirtyErr = err as WorktreeDirtyError;
      expect(dirtyErr.reason).toBe('both');
      expect(dirtyErr.dirtyFilesCount).toBe(1);
      expect(dirtyErr.unmergedCommitsCount).toBe(1);
      return true;
    });
    expect(beforeRemoveCalls).toBe(0);

    // 4. force: true 时先执行 onBeforeRemove 再执行归档钩子（注入 env）并强制移除
    const archiveLogEscaped = archiveLog.replace(/\\/gu, '/').replace(/'/gu, "\\'");
    const archiveCmd = `node -e "require('fs').writeFileSync('${archiveLogEscaped}', JSON.stringify({root:process.env.HALO_ROOT_PATH,wt:process.env.HALO_WORKTREE_PATH,branch:process.env.HALO_WORKTREE_BRANCH,offset:process.env.HALO_PORT_OFFSET}))"`;
    const removed = await removeProjectWorktree({
      worktreePath: created.worktreePath,
      force: true,
      portOffset: 100,
      archiveCommands: [archiveCmd],
      onBeforeRemove: () => {
        beforeRemoveCalls += 1;
      },
    });
    expect(beforeRemoveCalls).toBe(1);
    const canonicalRepo = await realpath(repo);
    expect(await realpath(removed.mainRepoPath)).toBe(canonicalRepo);
    const dump = JSON.parse(await readFile(archiveLog, 'utf8')) as Record<string, string>;
    expect(await realpath(dump.root!)).toBe(canonicalRepo);
    expect(dump.wt).toBe(created.worktreePath);
    expect(dump.branch).toBe('feat/clean-remove');
    expect(dump.offset).toBe('100');

    // 5. 干净且已合并的 worktree 可非强制移除并执行归档钩子
    const clean = await createProjectWorktree({
      repoPath: repo,
      branch: 'feat/merged',
      config: { copyFiles: [], setupCommands: [], verifyCommands: [] },
    });
    const cleanArchive = join(base, 'clean-archive.txt');
    const cleanArchiveEscaped = cleanArchive.replace(/\\/gu, '/').replace(/'/gu, "\\'");
    await removeProjectWorktree({
      worktreePath: clean.worktreePath,
      archiveCommands: [`node -e "require('fs').writeFileSync('${cleanArchiveEscaped}', 'ok')"`],
    });
    expect(await readFile(cleanArchive, 'utf8')).toBe('ok');
    expect(await listGitWorktrees(repo)).toHaveLength(1);
  });
});
