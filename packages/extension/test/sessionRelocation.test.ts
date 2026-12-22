import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeClaudeProjectDir, scanClaudeSessions } from '../src/claude/sessions.ts';
import { encodeCodebuddyProjectDir, scanCodebuddySessions } from '../src/codebuddy/sessions.ts';
import {
  executeSessionRelocation,
  parseSessionRelocationHistory,
  previewSessionRelocation,
  rewritePathPrefix,
  rollbackSessionRelocation,
  SESSION_RELOCATION_HISTORY_KEY,
  type RelocationManifest,
} from '../src/projects/SessionRelocationService.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'halo-reloc-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function exists(targetPath: string): Promise<boolean> {
  return lstat(targetPath)
    .then(() => true)
    .catch(() => false);
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('SessionRelocationService', () => {
  it('parses and sanitizes persisted relocation history', () => {
    expect(SESSION_RELOCATION_HISTORY_KEY).toBe('harnessDeck.sessionRelocations');
    expect(parseSessionRelocationHistory(null)).toEqual([]);
    expect(parseSessionRelocationHistory('invalid')).toEqual([]);

    const parsed = parseSessionRelocationHistory([
      {
        id: 'reloc-1',
        oldPath: '/work/old-a/',
        newPath: '/work/new-a/',
        migratedAt: 1000,
        totalSessions: 3,
        backupDir: '/storage/relocation-backups/reloc-1',
      },
      {
        id: 'reloc-2',
        oldPath: '/work/old-b',
        newPath: '/work/new-b',
        migratedAt: 2000,
        totalSessions: 5,
        backupDir: '/storage/relocation-backups/reloc-2',
        rolledBack: true,
      },
      // 更新同一 id 应以较新条目覆盖
      {
        id: 'reloc-1',
        oldPath: '/work/old-a',
        newPath: '/work/new-a',
        migratedAt: 1000,
        totalSessions: 3,
        backupDir: '/storage/relocation-backups/reloc-1',
        rolledBack: true,
      },
      // 非法条目应跳过
      { id: '', oldPath: '/a', newPath: '/b', migratedAt: 1, totalSessions: 0, backupDir: '/x' },
      { id: 'bad-count', oldPath: '/a', newPath: '/b', migratedAt: 1, totalSessions: -1, backupDir: '/x' },
      null,
    ]);

    expect(parsed).toEqual([
      {
        id: 'reloc-2',
        oldPath: '/work/old-b',
        newPath: '/work/new-b',
        migratedAt: 2000,
        totalSessions: 5,
        backupDir: '/storage/relocation-backups/reloc-2',
        rolledBack: true,
      },
      {
        id: 'reloc-1',
        oldPath: '/work/old-a',
        newPath: '/work/new-a',
        migratedAt: 1000,
        totalSessions: 3,
        backupDir: '/storage/relocation-backups/reloc-1',
        rolledBack: true,
      },
    ]);
  });

  it('rewrites path prefixes accurately while preserving subpaths and ignoring siblings', () => {
    expect(rewritePathPrefix('/workspace/app', '/workspace/app', '/workspace/renamed')).toBe(
      '/workspace/renamed',
    );
    expect(
      rewritePathPrefix('/workspace/app/packages/ui', '/workspace/app', '/workspace/renamed'),
    ).toBe('/workspace/renamed/packages/ui');
    expect(
      rewritePathPrefix('/workspace/app-v2/packages/ui', '/workspace/app', '/workspace/renamed'),
    ).toBeUndefined();
    expect(rewritePathPrefix('/other/app', '/workspace/app', '/workspace/renamed')).toBeUndefined();
    expect(
      rewritePathPrefix('c:\\Dev\\OldRepo\\Worktree\\Sub', 'C:\\Dev\\OldRepo', 'D:\\Repos\\NewRepo'),
    ).toBe('D:\\Repos\\NewRepo\\Worktree\\Sub');
    expect(
      rewritePathPrefix('C:\\Dev\\OldRepo2\\Sub', 'C:\\Dev\\OldRepo', 'D:\\Repos\\NewRepo'),
    ).toBeUndefined();
  });

  it('previews Claude, CodeBuddy, and Halo entries strictly read-only with accurate warnings', async () => {
    const root = await makeTempDir();
    const storageRoot = join(root, 'storage');
    const claudeConfigDir = join(root, 'claude');
    const codebuddyConfigDir = join(root, 'codebuddy');
    const oldPath = join(root, 'projects', 'old-app');
    const newPath = join(root, 'projects', 'new-app');

    // 创建 Claude Code 源目录（2 个主会话 + 1 个子代理文件）
    const claudeOldDir = join(claudeConfigDir, 'projects', encodeClaudeProjectDir(oldPath));
    await mkdir(claudeOldDir, { recursive: true });
    await writeFile(
      join(claudeOldDir, 'sess-1.jsonl'),
      `${JSON.stringify({ type: 'user', cwd: oldPath, message: { role: 'user', content: 'hi' } })}\n`,
      'utf8',
    );
    await writeFile(
      join(claudeOldDir, 'sess-2.jsonl'),
      `${JSON.stringify({ type: 'user', cwd: oldPath, message: { role: 'user', content: 'hello' } })}\n`,
      'utf8',
    );
    await writeFile(
      join(claudeOldDir, 'agent-sub-1.jsonl'),
      `${JSON.stringify({ type: 'assistant', cwd: oldPath })}\n`,
      'utf8',
    );

    // 创建 CodeBuddy 源目录（1 个主会话）
    const cbOldDir = join(codebuddyConfigDir, 'projects', encodeCodebuddyProjectDir(oldPath));
    await mkdir(cbOldDir, { recursive: true });
    await writeFile(
      join(cbOldDir, 'cb-1.jsonl'),
      `${JSON.stringify({ type: 'user', cwd: oldPath, message: { role: 'user', content: 'cb hi' } })}\n`,
      'utf8',
    );

    const plan = await previewSessionRelocation(`${oldPath}/`, newPath, {
      storageRoot,
      claudeConfigDir,
      codebuddyConfigDir,
      haloRecentProjects: [{ path: oldPath, name: 'old-app', lastOpenedAt: 100 }],
      haloProjectConfigs: {
        [oldPath]: { copyFiles: ['.env'], setupCommands: ['pnpm i'], verifyCommands: [] },
      },
      haloRegistryProjectPaths: [oldPath, join(oldPath, '.worktrees', 'feat-1'), '/unrelated/repo'],
    });

    expect(plan.oldPath).toBe(oldPath);
    expect(plan.newPath).toBe(newPath);
    expect(plan.items).toEqual([
      {
        store: 'claude',
        sourcePath: claudeOldDir,
        targetPath: join(claudeConfigDir, 'projects', encodeClaudeProjectDir(newPath)),
        sessionCount: 2,
        hasConflict: false,
      },
      {
        store: 'codebuddy',
        sourcePath: cbOldDir,
        targetPath: join(codebuddyConfigDir, 'projects', encodeCodebuddyProjectDir(newPath)),
        sessionCount: 1,
        hasConflict: false,
      },
      {
        store: 'halo-projects',
        sourcePath: oldPath,
        targetPath: newPath,
        sessionCount: 0,
        hasConflict: false,
      },
      {
        store: 'halo-registry',
        sourcePath: oldPath,
        targetPath: newPath,
        sessionCount: 2,
        hasConflict: false,
      },
    ]);
    expect(plan.totalSessions).toBe(5);
    // newPath 尚未在磁盘存在，应给出警告
    expect(plan.warnings.some((w) => w.includes('does not exist on disk'))).toBe(true);

    // 确认严格只读：不创建备份目录，不创建目标目录，不修改源目录
    expect(await exists(storageRoot)).toBe(false);
    expect(await exists(join(claudeConfigDir, 'projects', encodeClaudeProjectDir(newPath)))).toBe(
      false,
    );
    expect(await exists(claudeOldDir)).toBe(true);
    expect(await exists(cbOldDir)).toBe(true);

    // 0 会话场景应给出警告
    const emptyPlan = await previewSessionRelocation(join(root, 'missing-old'), newPath, {
      storageRoot,
      claudeConfigDir,
      codebuddyConfigDir,
    });
    expect(emptyPlan.totalSessions).toBe(0);
    expect(emptyPlan.warnings.some((w) => w.includes('No sessions found'))).toBe(true);

    // 路径相同或为空应拒绝
    await expect(
      previewSessionRelocation(oldPath, `${oldPath}/`, { storageRoot, claudeConfigDir, codebuddyConfigDir }),
    ).rejects.toThrow(/identical/i);
    await expect(
      previewSessionRelocation('   ', newPath, { storageRoot, claudeConfigDir, codebuddyConfigDir }),
    ).rejects.toThrow(/non-empty/i);
  });

  it('blocks execution on target conflict unless overwrite is true, and rollback restores overwritten target', async () => {
    const root = await makeTempDir();
    const storageRoot = join(root, 'storage');
    const claudeConfigDir = join(root, 'claude');
    const codebuddyConfigDir = join(root, 'codebuddy');
    const oldPath = join(root, 'old-repo');
    const newPath = join(root, 'new-repo');
    await mkdir(newPath, { recursive: true });

    const claudeOldDir = join(claudeConfigDir, 'projects', encodeClaudeProjectDir(oldPath));
    const claudeNewDir = join(claudeConfigDir, 'projects', encodeClaudeProjectDir(newPath));
    await mkdir(claudeOldDir, { recursive: true });
    await mkdir(claudeNewDir, { recursive: true });

    const oldSessionLine = JSON.stringify({
      type: 'user',
      cwd: oldPath,
      message: { role: 'user', content: 'from old repo' },
    });
    const existingTargetLine = JSON.stringify({
      type: 'user',
      cwd: newPath,
      message: { role: 'user', content: 'pre-existing target session' },
    });
    await writeFile(join(claudeOldDir, 'old-sess.jsonl'), `${oldSessionLine}\n`, 'utf8');
    await writeFile(join(claudeNewDir, 'existing-sess.jsonl'), `${existingTargetLine}\n`, 'utf8');

    const ctx = { storageRoot, claudeConfigDir, codebuddyConfigDir };

    // 预演应标出冲突与警告
    const preview = await previewSessionRelocation(oldPath, newPath, ctx);
    expect(preview.items[0]?.hasConflict).toBe(true);
    expect(preview.warnings.some((w) => w.includes('already exists'))).toBe(true);

    // 默认禁止覆盖并保持原盘不动
    await expect(executeSessionRelocation(oldPath, newPath, ctx)).rejects.toThrow(/already exists/i);
    expect(await exists(join(claudeOldDir, 'old-sess.jsonl'))).toBe(true);
    expect(await exists(join(claudeNewDir, 'existing-sess.jsonl'))).toBe(true);
    expect(await exists(join(claudeNewDir, 'old-sess.jsonl'))).toBe(false);

    // 开启 overwrite: true 后成功搬迁并备份原目标目录
    const { record } = await executeSessionRelocation(oldPath, newPath, {
      ...ctx,
      overwrite: true,
      now: 1_700_000_000_000,
    });
    expect(await exists(claudeOldDir)).toBe(false);
    expect(await exists(join(claudeNewDir, 'old-sess.jsonl'))).toBe(true);
    expect(await exists(join(claudeNewDir, 'existing-sess.jsonl'))).toBe(false);

    const migratedContent = await readFile(join(claudeNewDir, 'old-sess.jsonl'), 'utf8');
    expect(JSON.parse(migratedContent.trim())).toMatchObject({ cwd: newPath });

    // 回滚应同时还原原源目录与被覆盖前的原目标目录
    const rolled = await rollbackSessionRelocation(record.id, storageRoot);
    expect(rolled).toEqual({ restoredStores: 1, oldPath, newPath });
    expect(await readFile(join(claudeOldDir, 'old-sess.jsonl'), 'utf8')).toBe(`${oldSessionLine}\n`);
    expect(await readFile(join(claudeNewDir, 'existing-sess.jsonl'), 'utf8')).toBe(
      `${existingTargetLine}\n`,
    );
    expect(await exists(join(claudeNewDir, 'old-sess.jsonl'))).toBe(false);
  });

  it('relocates stores, rewrites jsonl & sessions-index safely, preserves subpaths/subagents, and rolls back cleanly', async () => {
    const root = await makeTempDir();
    const storageRoot = join(root, 'storage');
    const claudeConfigDir = join(root, 'claude');
    const codebuddyConfigDir = join(root, 'codebuddy');
    const oldPath = join(root, 'repos', 'alpha');
    const newPath = join(root, 'repos', 'beta');
    await mkdir(newPath, { recursive: true });

    const claudeOldDir = join(claudeConfigDir, 'projects', encodeClaudeProjectDir(oldPath));
    const claudeNewDir = join(claudeConfigDir, 'projects', encodeClaudeProjectDir(newPath));
    const cbOldDir = join(codebuddyConfigDir, 'projects', encodeCodebuddyProjectDir(oldPath));
    const cbNewDir = join(codebuddyConfigDir, 'projects', encodeCodebuddyProjectDir(newPath));

    await mkdir(join(claudeOldDir, 'sess-main', 'subagents'), { recursive: true });
    await mkdir(cbOldDir, { recursive: true });

    const siblingPath = `${oldPath}-sibling`;
    const mainJsonlOriginal = [
      JSON.stringify({
        type: 'user',
        cwd: oldPath,
        projectPath: oldPath,
        message: { role: 'user', content: `Keep message text referencing ${oldPath}` },
      }),
      '<<< corrupted non-json line that must stay intact >>>',
      '',
      JSON.stringify({
        type: 'assistant',
        cwd: join(oldPath, 'packages', 'web'),
        projectPath: join(oldPath, '.worktrees', 'feat-ui'),
      }),
      JSON.stringify({
        type: 'assistant',
        cwd: siblingPath,
        projectPath: '/unrelated/workspace',
      }),
    ].join('\n') + '\n';

    const topSubagentOriginal = `${JSON.stringify({ type: 'assistant', cwd: oldPath })}\n`;
    const nestedSubagentOriginal = `${JSON.stringify({
      type: 'assistant',
      cwd: join(oldPath, '.worktrees', 'feat-ui', 'src'),
    })}\n`;
    const sessionsIndexOriginal = `${JSON.stringify(
      {
        version: 1,
        originalPath: oldPath,
        entries: [
          {
            sessionId: 'sess-main',
            fullPath: join(claudeOldDir, 'sess-main.jsonl'),
            projectPath: oldPath,
            cwd: join(oldPath, 'packages', 'web'),
          },
        ],
      },
      null,
      2,
    )}\n`;
    const cbJsonlOriginal = `${JSON.stringify({
      type: 'user',
      cwd: oldPath,
      projectPath: join(oldPath, 'api'),
      message: { role: 'user', content: 'CodeBuddy prompt' },
    })}\n`;

    await writeFile(join(claudeOldDir, 'sess-main.jsonl'), mainJsonlOriginal, 'utf8');
    await writeFile(join(claudeOldDir, 'agent-top.jsonl'), topSubagentOriginal, 'utf8');
    await writeFile(
      join(claudeOldDir, 'sess-main', 'subagents', 'agent-nested.jsonl'),
      nestedSubagentOriginal,
      'utf8',
    );
    await writeFile(join(claudeOldDir, 'sessions-index.json'), sessionsIndexOriginal, 'utf8');
    await writeFile(join(claudeOldDir, 'notes.txt'), 'auxiliary note', 'utf8');
    await writeFile(join(cbOldDir, 'cb-main.jsonl'), cbJsonlOriginal, 'utf8');

    const { record, plan, migratedHaloPaths } = await executeSessionRelocation(oldPath, newPath, {
      storageRoot,
      claudeConfigDir,
      codebuddyConfigDir,
      haloRecentProjects: [{ path: oldPath, name: 'alpha', lastOpenedAt: 500 }],
      haloRegistryProjectPaths: [oldPath],
      now: 1_710_000_000_000,
    });

    expect(migratedHaloPaths).toEqual({ oldPath, newPath });
    expect(plan.totalSessions).toBe(3); // 1 claude + 1 codebuddy + 1 registry
    expect(record).toMatchObject({
      oldPath,
      newPath,
      migratedAt: 1_710_000_000_000,
      totalSessions: 3,
    });

    // 源目录已清理，目标目录已就绪
    expect(await exists(claudeOldDir)).toBe(false);
    expect(await exists(cbOldDir)).toBe(false);
    expect(await exists(claudeNewDir)).toBe(true);
    expect(await exists(cbNewDir)).toBe(true);

    // 验证主 JSONL 精确改写，非 JSON 行、兄弟前缀与对话正文均未被破坏
    const migratedMainLines = (
      await readFile(join(claudeNewDir, 'sess-main.jsonl'), 'utf8')
    ).split('\n');
    expect(JSON.parse(migratedMainLines[0]!)).toEqual({
      type: 'user',
      cwd: newPath,
      projectPath: newPath,
      message: { role: 'user', content: `Keep message text referencing ${oldPath}` },
    });
    expect(migratedMainLines[1]).toBe('<<< corrupted non-json line that must stay intact >>>');
    expect(migratedMainLines[2]).toBe('');
    expect(JSON.parse(migratedMainLines[3]!)).toEqual({
      type: 'assistant',
      cwd: join(newPath, 'packages', 'web'),
      projectPath: join(newPath, '.worktrees', 'feat-ui'),
    });
    expect(JSON.parse(migratedMainLines[4]!)).toEqual({
      type: 'assistant',
      cwd: siblingPath,
      projectPath: '/unrelated/workspace',
    });

    // 验证顶层与嵌套子代理文件以及附属文件均完整搬迁并改写
    expect(JSON.parse((await readFile(join(claudeNewDir, 'agent-top.jsonl'), 'utf8')).trim())).toEqual({
      type: 'assistant',
      cwd: newPath,
    });
    expect(
      JSON.parse(
        (
          await readFile(join(claudeNewDir, 'sess-main', 'subagents', 'agent-nested.jsonl'), 'utf8')
        ).trim(),
      ),
    ).toEqual({
      type: 'assistant',
      cwd: join(newPath, '.worktrees', 'feat-ui', 'src'),
    });
    expect(await readFile(join(claudeNewDir, 'notes.txt'), 'utf8')).toBe('auxiliary note');

    // 验证 sessions-index.json 改写
    const migratedIndex = JSON.parse(
      await readFile(join(claudeNewDir, 'sessions-index.json'), 'utf8'),
    ) as {
      originalPath: string;
      entries: { fullPath: string; projectPath: string; cwd: string }[];
    };
    expect(migratedIndex.originalPath).toBe(newPath);
    expect(migratedIndex.entries[0]).toMatchObject({
      fullPath: join(claudeNewDir, 'sess-main.jsonl'),
      projectPath: newPath,
      cwd: join(newPath, 'packages', 'web'),
    });

    // 验证 CodeBuddy 改写
    expect(JSON.parse((await readFile(join(cbNewDir, 'cb-main.jsonl'), 'utf8')).trim())).toMatchObject({
      cwd: newPath,
      projectPath: join(newPath, 'api'),
    });

    // 端到端校验：Claude / CodeBuddy 真实扫描器可直接在新路径扫出搬迁后的会话
    const scannedClaude = await scanClaudeSessions(newPath, claudeConfigDir);
    expect(scannedClaude.map((s) => ({ id: s.id, cwd: s.cwd }))).toEqual([
      { id: 'sess-main', cwd: newPath },
    ]);
    const scannedCb = await scanCodebuddySessions(newPath, codebuddyConfigDir);
    expect(scannedCb.map((s) => ({ id: s.id, cwd: s.cwd }))).toEqual([
      { id: 'cb-main', cwd: newPath },
    ]);

    // 校验备份 manifest 完整落盘
    const manifestPath = join(record.backupDir, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as RelocationManifest;
    expect(manifest.id).toBe(record.id);
    expect(manifest.oldPath).toBe(oldPath);
    expect(manifest.newPath).toBe(newPath);
    expect(manifest.stores).toHaveLength(2);
    expect(manifest.rolledBack).toBeUndefined();

    // 一键回滚应精确恢复原始内容并清除目标目录
    const rollbackRes = await rollbackSessionRelocation(record.id, storageRoot);
    expect(rollbackRes).toEqual({ restoredStores: 2, oldPath, newPath });

    expect(await exists(claudeNewDir)).toBe(false);
    expect(await exists(cbNewDir)).toBe(false);
    expect(await readFile(join(claudeOldDir, 'sess-main.jsonl'), 'utf8')).toBe(mainJsonlOriginal);
    expect(await readFile(join(claudeOldDir, 'agent-top.jsonl'), 'utf8')).toBe(topSubagentOriginal);
    expect(
      await readFile(join(claudeOldDir, 'sess-main', 'subagents', 'agent-nested.jsonl'), 'utf8'),
    ).toBe(nestedSubagentOriginal);
    expect(await readFile(join(claudeOldDir, 'sessions-index.json'), 'utf8')).toBe(
      sessionsIndexOriginal,
    );
    expect(await readFile(join(claudeOldDir, 'notes.txt'), 'utf8')).toBe('auxiliary note');
    expect(await readFile(join(cbOldDir, 'cb-main.jsonl'), 'utf8')).toBe(cbJsonlOriginal);

    // manifest 应标记为已回滚，重复回滚与非法 ID 均应报错
    const rolledManifest = JSON.parse(await readFile(manifestPath, 'utf8')) as RelocationManifest;
    expect(rolledManifest.rolledBack).toBe(true);

    await expect(rollbackSessionRelocation(record.id, storageRoot)).rejects.toThrow(
      /already been rolled back/i,
    );
    await expect(rollbackSessionRelocation('non-existent-id', storageRoot)).rejects.toThrow(
      /not found/i,
    );
    await expect(rollbackSessionRelocation('../escape', storageRoot)).rejects.toThrow(
      /Invalid relocation ID/i,
    );
  });

  it('handles paths that map to the same encoded Claude directory safely in place and rolls back', async () => {
    const root = await makeTempDir();
    const storageRoot = join(root, 'storage');
    const claudeConfigDir = join(root, 'claude');
    const codebuddyConfigDir = join(root, 'codebuddy');
    const oldPath = join(root, 'my-app');
    const newPath = join(root, 'my_app');
    await mkdir(newPath, { recursive: true });

    // Claude 将 `-` 与 `_` 都编码为 `-`，两个路径落到同一个目录
    const encodedDir = join(claudeConfigDir, 'projects', encodeClaudeProjectDir(oldPath));
    expect(encodeClaudeProjectDir(oldPath)).toBe(encodeClaudeProjectDir(newPath));
    await mkdir(encodedDir, { recursive: true });

    const originalLine = `${JSON.stringify({ type: 'user', cwd: oldPath, message: { role: 'user', content: 'same dir' } })}\n`;
    await writeFile(join(encodedDir, 's1.jsonl'), originalLine, 'utf8');

    const preview = await previewSessionRelocation(oldPath, newPath, {
      storageRoot,
      claudeConfigDir,
      codebuddyConfigDir,
    });
    expect(preview.items[0]?.hasConflict).toBe(false);
    expect(preview.warnings.some((w) => w.includes('in place'))).toBe(true);

    const { record } = await executeSessionRelocation(oldPath, newPath, {
      storageRoot,
      claudeConfigDir,
      codebuddyConfigDir,
      now: 1_720_000_000_000,
    });
    expect(await exists(encodedDir)).toBe(true);
    expect(JSON.parse((await readFile(join(encodedDir, 's1.jsonl'), 'utf8')).trim())).toMatchObject({
      cwd: newPath,
    });

    await rollbackSessionRelocation(record.id, storageRoot);
    expect(await readFile(join(encodedDir, 's1.jsonl'), 'utf8')).toBe(originalLine);
  });
});
