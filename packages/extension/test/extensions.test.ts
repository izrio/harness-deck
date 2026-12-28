import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpController, type AcpLink } from '../src/acp/AcpController.ts';
import { AcpError } from '../src/acp/connection.ts';
import {
  parseCodexTomlMcpServers,
  parseDshPatchYamlMcpServers,
  parseJsonc,
  scanAgentMcpConfigs,
} from '../src/extensions/mcpImporter.ts';
import {
  buildDshRuntimePatchYaml,
  deleteMcpServerSetting,
  importMcpServersSetting,
  mcpServersForBackend,
  parseMcpServersSetting,
  prepareBackendLaunch,
  toAcpMcpServers,
  toggleMcpServerSetting,
  upsertMcpServerSetting,
} from '../src/extensions/mcpService.ts';
import {
  deleteInstalledSkill,
  importLocalSkills,
  installSkillsFromGit,
  loadInstalledSkills,
  parseGitSkillSource,
  parseSkillMarkdown,
  discoverWorkspaceSkillsForBackend,
  scanAgentSkills,
  scanLocalSkillDirectory,
  scanSkillsFromGit,
  stageSkillsForBackend,
  syncInstalledSkill,
  updateSkillEntry,
} from '../src/extensions/skillService.ts';
import {
  BUILTIN_MCP_MARKET,
  BUILTIN_SKILL_MARKET,
  clearMarketCacheForTests,
  fetchMcpMarketDetail,
  fetchOnlineMcpMarket,
  fetchOnlineSkillMarket,
  fetchSkillMarketDetail,
  parseMcpMarketHtml,
  parseMcpRegistryPage,
  parseMcpRegistryPayload,
} from '../src/extensions/marketService.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Agent Skills (SKILL.md) 解析与 Git 仓库安装生命周期', () => {
  it('支持 GitHub 简写、GitHub/GitLab tree 子目录 URL，并拒绝危险 Git 参数与协议', () => {
    expect(parseGitSkillSource('anthropics/skills')).toEqual({
      repoUrl: 'https://github.com/anthropics/skills.git',
      displayRepo: 'anthropics/skills',
    });

    expect(parseGitSkillSource('https://github.com/anthropics/skills/tree/main/skills/frontend-design')).toEqual({
      repoUrl: 'https://github.com/anthropics/skills.git',
      displayRepo: 'anthropics/skills',
      ref: 'main',
      subpath: 'skills/frontend-design',
    });

    expect(parseGitSkillSource('https://gitlab.com/team/agent-pack/-/tree/v1.2.0/packs/audit')).toEqual({
      repoUrl: 'https://gitlab.com/team/agent-pack.git',
      displayRepo: 'team/agent-pack',
      ref: 'v1.2.0',
      subpath: 'packs/audit',
    });

    expect(() => parseGitSkillSource('--upload-pack=evil')).toThrow();
    expect(() => parseGitSkillSource('ext::sh -c whoami')).toThrow();
    expect(() => parseGitSkillSource('anthropics/skills', '-oProxyCommand=evil')).toThrow();
    expect(() => parseGitSkillSource('anthropics/skills', undefined, '../../etc')).toThrow();
  });

  it('解析 SKILL.md YAML Frontmatter 与正文摘要', () => {
    const parsed = parseSkillMarkdown(
      `---\nname: frontend-design\ndescription: >\n  Create distinctive, production-grade frontend interfaces\n  with clean typography.\n---\n\n# Frontend Design\nBody instructions.`,
      'fallback-dir',
    );
    expect(parsed).toEqual({
      name: 'frontend-design',
      description: 'Create distinctive, production-grade frontend interfaces with clean typography.',
    });

    const fallback = parseSkillMarkdown(`# Security Review\n\nAudit auth boundaries and SQL queries.\n`, 'sec-review');
    expect(fallback).toEqual({
      name: 'sec-review',
      description: 'Audit auth boundaries and SQL queries.',
    });
  });

  it('从真实 Git 仓库扫描、安装、防越界软链、同步更新、限定 Agent、生成挂载目录并卸载', async () => {
    const repoDir = await makeTempDir('hd-skill-repo-');
    const storageRoot = await makeTempDir('hd-skill-storage-');
    const outsideFile = join(storageRoot, 'secret-outside.txt');
    await writeFile(outsideFile, 'TOP_SECRET', 'utf8');

    const skillADir = join(repoDir, 'skills', 'code-review');
    const skillBDir = join(repoDir, 'skills', 'doc-writer');
    await mkdir(join(skillADir, 'scripts'), { recursive: true });
    await mkdir(skillBDir, { recursive: true });

    await writeFile(
      join(skillADir, 'SKILL.md'),
      `---\nname: code-review\ndescription: Deep code review checklist\n---\n\nCheck edge cases and types.\n`,
      'utf8',
    );
    await writeFile(join(skillADir, 'scripts', 'lint.sh'), '#!/bin/sh\necho ok\n', 'utf8');
    // 制造指向仓库外部的恶意软链接，验证安装器会自动忽略越界软链接
    await symlink(outsideFile, join(skillADir, 'leak.txt'));

    await writeFile(
      join(skillBDir, 'SKILL.md'),
      `---\nname: doc-writer\ndescription: Technical documentation writer\n---\n\nWrite concise docs.\n`,
      'utf8',
    );

    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init skills'], { cwd: repoDir, stdio: 'ignore' });

    // 1. 扫描 Git 仓库技能
    const scanned = await scanSkillsFromGit({ repoUrl: repoDir });
    expect(scanned.skills.map((s) => s.name)).toEqual(['code-review', 'doc-writer']);

    // 2. 选择性安装 code-review 并随后安装 doc-writer（限定 claude）
    const firstInstall = await installSkillsFromGit({
      storageRoot,
      repoUrl: repoDir,
      selectedSubpaths: ['skills/code-review'],
      now: 1_000,
    });
    expect(firstInstall.installed).toHaveLength(1);
    expect(firstInstall.installed[0]!.name).toBe('code-review');
    expect(firstInstall.installed[0]!.commit).toBeTruthy();
    // 附属脚本保留，越界软链被拦截丢弃
    const installedDirA = join(storageRoot, 'skills', 'installed', 'code-review');
    expect(existsSync(join(installedDirA, 'scripts', 'lint.sh'))).toBe(true);
    expect(existsSync(join(installedDirA, 'leak.txt'))).toBe(false);

    await installSkillsFromGit({
      storageRoot,
      repoUrl: repoDir,
      selectedSubpaths: ['skills/doc-writer'],
      agents: ['claude'],
      now: 1_100,
    });

    const loaded = await loadInstalledSkills(storageRoot);
    expect(loaded.map((s) => s.id)).toEqual(['code-review', 'doc-writer']);

    // 3. 验证按目标 Agent 生成运行时挂载目录（dsh 只拿到通用技能，claude 拿到两个技能）
    const dshBundle = await stageSkillsForBackend(storageRoot, 'dsh', loaded);
    expect(dshBundle.skills.map((s) => s.id)).toEqual(['code-review']);
    expect(existsSync(join(dshBundle.skillsDir, 'code-review', 'SKILL.md'))).toBe(true);

    const claudeBundle = await stageSkillsForBackend(storageRoot, 'claude', loaded);
    expect(claudeBundle.skills.map((s) => s.id)).toEqual(['code-review', 'doc-writer']);
    expect(existsSync(join(claudeBundle.bundleDir, '.claude', 'skills', 'doc-writer', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(claudeBundle.bundleDir, '.codebuddy', 'skills', 'code-review', 'SKILL.md'))).toBe(true);

    // 4. 上游仓库提交新内容后，执行 syncInstalledSkill 同步更新
    await writeFile(
      join(skillADir, 'SKILL.md'),
      `---\nname: code-review\ndescription: Updated review checklist v2\n---\n\nCheck security too.\n`,
      'utf8',
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'update code-review'], { cwd: repoDir, stdio: 'ignore' });

    const synced = await syncInstalledSkill({ storageRoot, id: 'code-review', now: 2_000 });
    const syncedReview = synced.find((s) => s.id === 'code-review')!;
    expect(syncedReview.description).toBe('Updated review checklist v2');
    expect(syncedReview.commit).not.toBe(firstInstall.installed[0]!.commit);

    // 5. 切换启用状态与限定 Agent，最后卸载
    const toggled = await updateSkillEntry({ storageRoot, id: 'code-review', enabled: false, agents: ['dsh'] });
    expect(toggled.find((s) => s.id === 'code-review')).toMatchObject({ enabled: false, agents: ['dsh'] });

    const afterDelete = await deleteInstalledSkill(storageRoot, 'code-review');
    expect(afterDelete.map((s) => s.id)).toEqual(['doc-writer']);
    expect(existsSync(installedDirA)).toBe(false);
  });
});

describe('统一 MCP 服务器管理、各 Agent 配置导入与启动注入', () => {
  it('增删改查 MCP 服务器配置、转换为 ACP 线协议与生成 dsh Cordis patch', async () => {
    let raw: unknown = [];
    raw = upsertMcpServerSetting(raw, {
      name: 'filesystem',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/repo'],
      env: { LOG_LEVEL: 'info' },
      agents: ['dsh', 'claude', 'oh-my-pi', 'codebuddy', 'zcode'],
    });
    raw = upsertMcpServerSetting(raw, {
      name: 'context7',
      transport: 'http',
      url: 'https://mcp.context7.com/mcp',
      headers: { Authorization: 'Bearer secret' },
      agents: ['dsh', 'claude'],
    });

    const servers = parseMcpServersSetting(raw);
    expect(servers).toHaveLength(2);

    // ACP 标准转换：当代理支持 http MCP 时同时包含 stdio 和 http；否则自动过滤出 stdio
    const fullWire = toAcpMcpServers(servers, { http: true });
    expect(fullWire).toEqual([
      {
        name: 'filesystem',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '/repo'],
        env: [{ name: 'LOG_LEVEL', value: 'info' }],
      },
      {
        type: 'http',
        name: 'context7',
        url: 'https://mcp.context7.com/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer secret' }],
      },
    ]);
    const stdioOnlyWire = toAcpMcpServers(servers, { http: false });
    expect(stdioOnlyWire).toHaveLength(1);
    expect(stdioOnlyWire[0]!.name).toBe('filesystem');

    // dsh Cordis patch YAML 生成
    const patchYaml = buildDshRuntimePatchYaml({
      skillsDir: '/tmp/bundle/skills',
      skillCount: 1,
      mcpServers: servers,
    });
    expect(patchYaml).toContain('@deepseek-ai/dsh-skill-filesystem');
    expect(patchYaml).toContain('/tmp/bundle/skills');
    expect(patchYaml).toContain('@deepseek-ai/dsh-mcp-client');
    expect(patchYaml).toContain('transport: stdio');
    expect(patchYaml).toContain('transport: streamable-http');

    // prepareBackendLaunch 按不同 Agent 生成准确的启动参数
    const storageRoot = await makeTempDir('hd-launch-');
    const skillDir = join(storageRoot, 'skills', 'installed', 'my-skill');
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: my-skill\ndescription: demo\n---\nBody', 'utf8');
    const skills = [
      {
        id: 'my-skill',
        name: 'my-skill',
        description: 'demo',
        repoUrl: 'https://github.com/org/repo.git',
        skillMdPath: join(skillDir, 'SKILL.md'),
        enabled: true,
        installedAt: 1,
        updatedAt: 1,
      },
    ];

    const dshPrepared = await prepareBackendLaunch({
      storageRoot,
      profile: { id: 'dsh', name: 'DeepSeek', kind: 'dsh' },
      skills,
      mcpServers: servers,
    });
    expect(dshPrepared.launcherArgs[0]).toBe('--patch');
    const writtenPatch = await readFile(dshPrepared.launcherArgs[1]!, 'utf8');
    expect(writtenPatch).toContain('hd-mcp-filesystem');

    const ompPrepared = await prepareBackendLaunch({
      storageRoot,
      profile: { id: 'oh-my-pi', name: 'Pi', kind: 'acp', command: 'omp', args: ['acp'], env: {} },
      skills,
      mcpServers: servers,
    });
    expect(ompPrepared.extraArgs[0]).toBe('--skill');
    expect(ompPrepared.mcpServers.map((s) => s.id)).toEqual(['filesystem']);

    const cbPrepared = await prepareBackendLaunch({
      storageRoot,
      profile: { id: 'codebuddy', name: 'CodeBuddy', kind: 'acp', command: 'codebuddy', args: ['--acp'], env: {} },
      skills,
      mcpServers: servers,
    });
    expect(cbPrepared.extraArgs).toEqual(['--add-dir', cbPrepared.skillBundleDir]);

    const claudePrepared = await prepareBackendLaunch({
      storageRoot,
      profile: { id: 'claude', name: 'Claude Code', kind: 'acp', command: 'claude-agent-acp', args: [], env: {} },
      skills,
      mcpServers: servers,
    });
    expect(claudePrepared.skillMode).toBe('claude-meta');
    expect(claudePrepared.mcpServers.map((s) => s.id)).toEqual(['filesystem', 'context7']);

    // toggle & import & delete
    const toggled = toggleMcpServerSetting(raw, { id: 'filesystem', enabled: false, agents: ['claude'] });
    expect(parseMcpServersSetting(toggled).find((s) => s.id === 'filesystem')).toMatchObject({
      enabled: false,
      agents: ['claude'],
    });

    const imported = importMcpServersSetting(
      toggled,
      [{ name: 'sentry', transport: 'sse', url: 'https://mcp.sentry.dev/sse', importedFrom: 'Cursor' }],
      ['dsh'],
    );
    expect(parseMcpServersSetting(imported).find((s) => s.id === 'sentry')).toMatchObject({
      transport: 'sse',
      importedFrom: 'Cursor',
      agents: ['dsh'],
    });

    const afterDel = deleteMcpServerSetting(imported, 'context7');
    expect(parseMcpServersSetting(afterDel).map((s) => s.id)).toEqual(['filesystem', 'sentry']);
  });

  it('从 Claude Code、DeepSeek (dsh)、Pi、CodeBuddy、Codex、OpenCode 与 VS Code 配置文件扫描导入 MCP', async () => {
    const homeDir = await makeTempDir('hd-mcp-home-');
    const workspacePath = await makeTempDir('hd-mcp-ws-');

    // 1. Claude Code ~/.claude.json（含全局与项目级 mcpServers）
    await writeFile(
      join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: 'tok' } },
        },
        projects: {
          [workspacePath]: {
            mcpServers: {
              projDb: { type: 'http', url: 'https://db.internal/mcp', headers: { 'X-Key': '123' } },
            },
          },
        },
      }),
      'utf8',
    );

    // 2. DeepSeek ~/.dsh/cordis.patch.yml
    await mkdir(join(homeDir, '.dsh'), { recursive: true });
    await writeFile(
      join(homeDir, '.dsh', 'cordis.patch.yml'),
      [
        '- insert:',
        '    - id: mcp-fetch',
        "      name: '@deepseek-ai/dsh-mcp-client'",
        '      config:',
        '        serverName: dsh-fetch',
        '        transport: streamable-http',
        '        url: "https://fetch.example.com/mcp"',
      ].join('\n'),
      'utf8',
    );

    // 3. Pi ~/.omp/agent/mcp.json
    await mkdir(join(homeDir, '.omp', 'agent'), { recursive: true });
    await writeFile(
      join(homeDir, '.omp', 'agent', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          memory: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] },
        },
      }),
      'utf8',
    );

    // 4. Codex ~/.codex/config.toml
    await mkdir(join(homeDir, '.codex'), { recursive: true });
    await writeFile(
      join(homeDir, '.codex', 'config.toml'),
      [
        '[mcp_servers.openai_docs]',
        'url = "https://developers.openai.com/mcp"',
        '',
        '[mcp_servers.sqlite]',
        'command = "uvx"',
        'args = ["mcp-server-sqlite", "--db", "test.db"]',
        '[mcp_servers.sqlite.env]',
        'SQLITE_RO = "1"',
      ].join('\n'),
      'utf8',
    );

    // 5. OpenCode ~/.config/opencode/opencode.jsonc（带注释、尾逗号与 URL）
    await mkdir(join(homeDir, '.config', 'opencode'), { recursive: true });
    const jsoncContent = `{
      // OpenCode MCP 配置
      "mcp": {
        "local_git": {
          "type": "local",
          "command": ["uvx", "mcp-server-git"],
          "environment": { "GIT_TRACE": "0" },
        },
        "remote_docs": {
          "type": "remote",
          "url": "https://docs.opencode.ai/mcp", // 保留 URL 双斜杠
        },
      },
    }`;
    expect(parseJsonc(jsoncContent)).toBeTruthy();
    await writeFile(join(homeDir, '.config', 'opencode', 'opencode.jsonc'), jsoncContent, 'utf8');

    // 6. Workspace .vscode/mcp.json (`servers` 字段)
    await mkdir(join(workspacePath, '.vscode'), { recursive: true });
    await writeFile(
      join(workspacePath, '.vscode', 'mcp.json'),
      JSON.stringify({
        servers: {
          playwright: { command: 'npx', args: ['@playwright/mcp@latest'] },
        },
      }),
      'utf8',
    );

    expect(parseCodexTomlMcpServers('invalid')).toEqual([]);
    expect(parseDshPatchYamlMcpServers('')).toEqual([]);

    const result = await scanAgentMcpConfigs({
      homeDir,
      workspacePath,
      existingIds: new Set(['github']),
    });

    const names = result.items.map((i) => i.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'github',
        'projDb',
        'dsh-fetch',
        'memory',
        'openai_docs',
        'sqlite',
        'local_git',
        'remote_docs',
        'playwright',
      ]),
    );

    const gh = result.items.find((i) => i.name === 'github')!;
    expect(gh.conflict).toBe(true);
    expect(gh.sourceAgentName).toBe('Claude Code');

    const localGit = result.items.find((i) => i.name === 'local_git')!;
    expect(localGit).toMatchObject({
      transport: 'stdio',
      command: 'uvx',
      args: ['mcp-server-git'],
      env: { GIT_TRACE: '0' },
    });
  });

  it('AcpController 在 session/new 中传递选中的 MCP 服务器与 Claude Skills 目录，并在远程 MCP 不兼容时自动回退到 stdio', async () => {
    const newSessionCalls: unknown[] = [];
    let rejectRemoteOnce = true;

    const link: AcpLink = {
      request: async <T,>(method: string, params: unknown): Promise<T> => {
        if (method === 'session/new') {
          newSessionCalls.push(params);
          const mcpList = (params as { mcpServers?: { type?: string }[] }).mcpServers ?? [];
          if (rejectRemoteOnce && mcpList.some((m) => m.type === 'http')) {
            rejectRemoteOnce = false;
            throw new AcpError(method, -32602, 'Invalid params: http mcp unsupported');
          }
          return { sessionId: 'sess-1' } as T;
        }
        return {} as T;
      },
      notify: () => undefined,
    };

    const controller = new AcpController({
      workspacePath: '/workspace',
      post: () => undefined,
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
      restartRuntime: () => undefined,
      loadActiveSessionId: () => undefined,
      saveActiveSessionId: () => undefined,
      loadSessions: () => [],
      saveSessions: () => undefined,
      backends: () => ({ items: [{ id: 'claude', name: 'Claude Code', kind: 'acp' }], active: 'claude' }),
      mcpServers: () => [
        {
          id: 'fs',
          name: 'fs',
          transport: 'stdio',
          command: 'npx',
          args: ['server-fs'],
          enabled: true,
          agents: ['claude'],
        },
        {
          id: 'remote',
          name: 'remote',
          transport: 'http',
          url: 'https://mcp.example.com/mcp',
          enabled: true,
          agents: ['claude'],
        },
      ],
      skillsContext: () => ({
        mode: 'claude-meta',
        bundleDir: '/storage/runtime/bundles/claude',
        skills: [
          {
            id: 'frontend-design',
            name: 'frontend-design',
            description: 'UI polish skill',
            repoUrl: 'https://github.com/anthropics/skills.git',
            skillMdPath: '/storage/skills/installed/frontend-design/SKILL.md',
            enabled: true,
            installedAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    });

    controller.setLink(link, {
      agentCapabilities: {
        mcpCapabilities: { http: true },
      },
    });

    await controller.handle({ type: 'sendMessage', payload: { text: 'hello', includeActive: false } });

    expect(newSessionCalls).toHaveLength(2);
    // 第一次尝试同时携带 stdio + http MCP 以及 Claude additionalDirectories
    expect(newSessionCalls[0]).toMatchObject({
      cwd: '/workspace',
      _meta: {
        claudeCode: {
          options: {
            additionalDirectories: ['/storage/runtime/bundles/claude'],
          },
        },
      },
    });
    expect((newSessionCalls[0] as { mcpServers: unknown[] }).mcpServers).toHaveLength(2);
    // 遇到 -32602 后自动降级保留 stdio MCP 成功建会话
    expect((newSessionCalls[1] as { mcpServers: { name: string }[] }).mcpServers.map((m) => m.name)).toEqual(['fs']);

    // 快照的斜杠命令中包含已安装的 Skill
    expect(controller.snapshot().commands.some((c) => c.name === 'frontend-design')).toBe(true);
    controller.dispose();
  });

  it('支持扫描本机/工作区 Agent 技能目录、手动目录扫描、本地安全导入与本地同步更新', async () => {
    const homeDir = await makeTempDir('hd-skill-home-');
    const workspacePath = await makeTempDir('hd-skill-ws-');
    const storageRoot = await makeTempDir('hd-skill-store-');
    const customDir = await makeTempDir('hd-skill-custom-');

    const claudeSkillDir = join(homeDir, '.claude', 'skills', 'code-review');
    await mkdir(claudeSkillDir, { recursive: true });
    await writeFile(
      join(claudeSkillDir, 'SKILL.md'),
      '---\nname: code-review\ndescription: Review TypeScript PRs\n---\nCheck types and tests.\n',
      'utf8',
    );

    const wsSkillDir = join(workspacePath, '.agents', 'skills', 'ui-style');
    await mkdir(wsSkillDir, { recursive: true });
    await writeFile(
      join(wsSkillDir, 'SKILL.md'),
      '---\nname: ui-style\ndescription: Polish UI\n---\nKeep spacing tight.\n',
      'utf8',
    );

    const customSkillDir = join(customDir, 'release-check');
    await mkdir(customSkillDir, { recursive: true });
    await writeFile(
      join(customSkillDir, 'SKILL.md'),
      '---\nname: release-check\ndescription: Pre-release checks\n---\nRun tests.\n',
      'utf8',
    );

    const scanned = await scanAgentSkills({
      homeDir,
      workspacePath,
      storageRoot,
      existingIds: new Set(['ui-style']),
    });
    expect(scanned.items.map((i) => i.name).sort()).toEqual(['code-review', 'ui-style']);
    expect(scanned.items.find((i) => i.name === 'code-review')?.sourceAgentName).toBe('Claude Code');
    expect(scanned.items.find((i) => i.name === 'ui-style')?.conflict).toBe(true);

    const picked = await scanLocalSkillDirectory(customDir);
    expect(picked).toHaveLength(1);
    expect(picked[0]?.name).toBe('release-check');

    const imported = await importLocalSkills({
      storageRoot,
      skills: [
        { sourceDir: claudeSkillDir, importedFrom: 'Claude Code' },
        { sourceDir: picked[0]!.sourceDir, importedFrom: picked[0]!.sourceAgentName },
      ],
      agents: ['claude', 'codex'],
    });
    expect(imported.installed.map((s) => s.id)).toEqual(['code-review', 'release-check']);
    expect(imported.installed[0]).toMatchObject({
      sourceKind: 'local',
      importedFrom: 'Claude Code',
      agents: ['claude', 'codex'],
    });
    expect(existsSync(imported.installed[0]!.skillMdPath)).toBe(true);

    // 修改源目录 SKILL.md 后同步更新
    await writeFile(
      join(claudeSkillDir, 'SKILL.md'),
      '---\nname: code-review\ndescription: Updated review guide\n---\nUpdated content.\n',
      'utf8',
    );
    const synced = await syncInstalledSkill({ storageRoot, id: 'code-review' });
    expect(synced.find((s) => s.id === 'code-review')?.description).toBe('Updated review guide');

    // 验证 scanAgentSkills 与 discoverWorkspaceSkillsForBackend 支持工作区 .zcode/skills、.gemini/skills 等目录
    const zcodeWsSkillDir = join(workspacePath, '.zcode', 'skills', 'zcode-helper');
    await mkdir(zcodeWsSkillDir, { recursive: true });
    await writeFile(
      join(zcodeWsSkillDir, 'SKILL.md'),
      '---\nname: zcode-helper\ndescription: Project ZCode skill\n---\nHelp with ZCode.\n',
      'utf8',
    );
    const scannedWithZcode = await scanAgentSkills({ homeDir, workspacePath, storageRoot });
    expect(scannedWithZcode.items.find((i) => i.name === 'zcode-helper')?.sourceAgentName).toBe('ZCode');

    const zcodeLocal = await discoverWorkspaceSkillsForBackend(workspacePath, 'zcode', { homeDir });
    expect(zcodeLocal.map((s) => s.name).sort()).toEqual(['ui-style', 'zcode-helper']);

    const claudeLocal = await discoverWorkspaceSkillsForBackend(workspacePath, 'claude', {
      homeDir,
      includeUserHome: true,
    });
    expect(claudeLocal.map((s) => s.name).sort()).toEqual(['code-review', 'ui-style']);

    // 自定义 ACP backendId（如 antigravity-2）也能识别到 .gemini/antigravity/skills
    const agyWsSkillDir = join(workspacePath, '.gemini', 'antigravity', 'skills', 'agy-review');
    await mkdir(agyWsSkillDir, { recursive: true });
    await writeFile(
      join(agyWsSkillDir, 'SKILL.md'),
      '---\nname: agy-review\ndescription: Antigravity workspace skill\n---\nReview.\n',
      'utf8',
    );
    const customAgyLocal = await discoverWorkspaceSkillsForBackend(workspacePath, 'antigravity-2', { homeDir });
    expect(customAgyLocal.map((s) => s.name).sort()).toEqual(['agy-review', 'ui-style']);
  });

  it('在线扩展市场：支持 MCP Registry 实时解析、GitHub 技能实时拉取、缓存与离线兜底', async () => {
    clearMarketCacheForTests();

    const parsed = parseMcpRegistryPayload({
      servers: [
        {
          server: {
            name: 'io.github.acme/super-db',
            description: 'Query Postgres and SQLite databases live',
            version: '1.2.0',
            packages: [
              {
                registryType: 'npm',
                identifier: '@acme/super-db-mcp',
                environmentVariables: [{ name: 'DB_URL', isRequired: true }],
              },
            ],
          },
          _meta: { 'io.modelcontextprotocol.registry/official': { isLatest: true } },
        },
        {
          server: {
            name: 'com.figma/figma-mcp',
            description: 'Inspect Figma frames',
            version: '2.0.0',
            remotes: [{ type: 'streamable-http', url: 'https://mcp.figma.com/mcp' }],
          },
        },
      ],
    });
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      id: 'super-db',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@acme/super-db-mcp'],
      envKeys: ['DB_URL'],
      needsConfig: true,
      category: 'data',
      version: '1.2.0',
    });
    expect(parsed[1]).toMatchObject({
      id: 'figma-mcp',
      transport: 'http',
      url: 'https://mcp.figma.com/mcp',
      category: 'collab',
    });

    // 在线拉取 MCP 市场并命中缓存，force 可跳过缓存
    let mcpCalls = 0;
    const mockMcpFetch: typeof fetch = async () => {
      mcpCalls++;
      return new Response(
        JSON.stringify({
          servers: [
            {
              server: {
                name: 'io.example/live-tool',
                description: 'Live registry server',
                version: '0.9.1',
                remotes: [{ type: 'streamable-http', url: 'https://live.example.com/mcp' }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const firstMcp = await fetchOnlineMcpMarket({ query: 'live', fetchImpl: mockMcpFetch });
    expect(firstMcp.source).toBe('online');
    expect(firstMcp.items[0]?.id).toBe('live-tool');
    await fetchOnlineMcpMarket({ query: 'live', fetchImpl: mockMcpFetch });
    expect(mcpCalls).toBe(1);
    await fetchOnlineMcpMarket({ query: 'live', force: true, fetchImpl: mockMcpFetch });
    expect(mcpCalls).toBe(2);

    // 断网时 MCP 市场回退到离线精选目录
    const fallbackMcp = await fetchOnlineMcpMarket({
      query: 'offline-test',
      force: true,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    expect(fallbackMcp.source).toBe('fallback');
    expect(fallbackMcp.items.length).toBe(BUILTIN_MCP_MARKET.length);
    expect(fallbackMcp.error).toContain('ECONNREFUSED');

    // 在线拉取 GitHub 技能仓库树 + SKILL.md Frontmatter，并支持 skills.sh 在线搜索
    const mockSkillFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('skills.sh/api/search')) {
        const parsedUrl = new URL(url);
        const q = parsedUrl.searchParams.get('q') ?? '';
        if (q === 'tailwind') {
          return new Response(
            JSON.stringify({
              skills: [
                {
                  id: 'community/skills/tailwind-pro',
                  source: 'community/skills',
                  skillId: 'tailwind-pro',
                  name: 'tailwind-pro',
                  installs: 12400,
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ skills: [] }), { status: 200 });
      }
      if (url.includes('/repos/anthropics/skills/git/trees/')) {
        return new Response(
          JSON.stringify({
            tree: [{ type: 'blob', path: 'skills/brand-new-skill/SKILL.md' }],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/repos/vercel-labs/agent-skills/git/trees/')) {
        return new Response(JSON.stringify({ tree: [] }), { status: 200 });
      }
      if (url.includes('brand-new-skill/SKILL.md')) {
        return new Response('---\nname: brand-new-skill\ndescription: Live React UI toolkit\n---\nBody\n', {
          status: 200,
        });
      }
      return new Response('not found', { status: 404 });
    };
    const onlineSkills = await fetchOnlineSkillMarket({ force: true, fetchImpl: mockSkillFetch });
    expect(onlineSkills.source).toBe('online');
    expect(onlineSkills.items).toEqual([
      expect.objectContaining({
        id: 'anthropic:brand-new-skill',
        name: 'brand-new-skill',
        description: 'Live React UI toolkit',
        category: 'frontend',
      }),
    ]);

    const searchedSkills = await fetchOnlineSkillMarket({ query: 'tailwind', force: true, fetchImpl: mockSkillFetch });
    expect(searchedSkills.source).toBe('online');
    expect(searchedSkills.query).toBe('tailwind');
    expect(searchedSkills.items).toEqual([
      expect.objectContaining({
        id: 'community/skills/tailwind-pro',
        name: 'tailwind-pro',
        repo: 'community/skills',
        subpath: 'skills/tailwind-pro',
        installs: 12400,
      }),
    ]);

    // 断网时技能市场回退到离线精选目录
    const fallbackSkills = await fetchOnlineSkillMarket({
      force: true,
      fetchImpl: async () => {
        throw new Error('network down');
      },
    });
    expect(fallbackSkills.source).toBe('fallback');
    expect(fallbackSkills.items.length).toBe(BUILTIN_SKILL_MARKET.length);
    expect(fallbackSkills.error).toContain('network down');
  });

  it('在线技能市场优先对接 skills.sh 榜单分页，并支持按需拉取技能详情（含目录发现与页面回退）', async () => {
    clearMarketCacheForTests();
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://skills.sh/api/skills/all-time/0') {
        return new Response(
          JSON.stringify({
            skills: [
              {
                source: 'vercel-labs/skills',
                skillId: 'find-skills',
                name: 'find-skills',
                installs: 4651583,
                isOfficial: true,
              },
            ],
            total: 9907,
            hasMore: true,
            page: 0,
          }),
          { status: 200 },
        );
      }
      if (url === 'https://skills.sh/api/skills/trending/0') {
        return new Response(
          JSON.stringify({
            skills: [
              {
                source: 'mattpocock/skills',
                skillId: 'improve-arch',
                name: 'improve-arch',
                installs: 12000,
              },
            ],
            total: 200,
            hasMore: false,
            page: 0,
          }),
          { status: 200 },
        );
      }
      if (url === 'https://raw.githubusercontent.com/vercel-labs/skills/main/skills/find-skills/SKILL.md') {
        return new Response(
          '---\nname: find-skills\ndescription: Discover and install agent skills\n---\n\n# Find Skills\n\nDetailed guide here.\n',
          { status: 200 },
        );
      }
      if (url === 'https://api.github.com/repos/mattpocock/skills/git/trees/HEAD?recursive=1') {
        return new Response(
          JSON.stringify({
            tree: [{ type: 'blob', path: '.claude/skills/improve-arch/SKILL.md' }],
          }),
          { status: 200 },
        );
      }
      if (url === 'https://raw.githubusercontent.com/mattpocock/skills/HEAD/.claude/skills/improve-arch/SKILL.md') {
        return new Response(
          '---\nname: improve-arch\ndescription: Refactor architecture cleanly\n---\n\n# Improve Architecture\n',
          { status: 200 },
        );
      }
      if (url === 'https://skills.sh/acme/only-web/web-skill') {
        return new Response(
          '<html><head><meta name="description" content="Fallback summary from skills.sh" /></head><body><div class="prose prose-invert"><h1>Web Skill</h1><p>Loaded directly from skills.sh page.</p></div></body></html>',
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const allTime = await fetchOnlineSkillMarket({ force: true, fetchImpl: mockFetch });
    expect(allTime.source).toBe('online');
    expect(allTime.sort).toBe('all-time');
    expect(allTime.total).toBe(9907);
    expect(allTime.hasMore).toBe(true);
    expect(allTime.items).toEqual([
      expect.objectContaining({
        name: 'find-skills',
        repo: 'vercel-labs/skills',
        skillId: 'find-skills',
        url: 'https://skills.sh/vercel-labs/skills/find-skills',
        installs: 4651583,
        isOfficial: true,
      }),
    ]);

    const trending = await fetchOnlineSkillMarket({ sort: 'trending', force: true, fetchImpl: mockFetch });
    expect(trending.source).toBe('online');
    expect(trending.sort).toBe('trending');
    expect(trending.items[0]?.name).toBe('improve-arch');

    // 1. 直接命中 raw.githubusercontent.com 的 SKILL.md
    const directDetail = await fetchSkillMarketDetail({
      id: 'vercel-labs/skills/find-skills',
      name: 'find-skills',
      repo: 'vercel-labs/skills',
      skillId: 'find-skills',
      subpath: 'skills/find-skills',
      installs: 4651583,
      isOfficial: true,
      fetchImpl: mockFetch,
    });
    expect(directDetail.description).toBe('Discover and install agent skills');
    expect(directDetail.markdown).toContain('# Find Skills');
    expect(directDetail.markdown).not.toContain('---');
    expect(directDetail.url).toBe('https://skills.sh/vercel-labs/skills/find-skills');
    expect(directDetail.installCommand).toBe('npx skills add vercel-labs/skills --skill find-skills');

    // 2. 自定义目录通过 GitHub Tree API 自动定位并更新 subpath
    const discoveredDetail = await fetchSkillMarketDetail({
      id: 'mattpocock/skills/improve-arch',
      name: 'improve-arch',
      repo: 'mattpocock/skills',
      skillId: 'improve-arch',
      subpath: 'skills/improve-arch',
      fetchImpl: mockFetch,
    });
    expect(discoveredDetail.subpath).toBe('.claude/skills/improve-arch');
    expect(discoveredDetail.description).toBe('Refactor architecture cleanly');
    expect(discoveredDetail.markdown).toContain('# Improve Architecture');

    // 3. GitHub 均未命中时回退解析 skills.sh 详情页正文
    const pageFallbackDetail = await fetchSkillMarketDetail({
      id: 'acme/only-web/web-skill',
      name: 'web-skill',
      repo: 'acme/only-web',
      skillId: 'web-skill',
      fetchImpl: mockFetch,
    });
    expect(pageFallbackDetail.description).toBe('Fallback summary from skills.sh');
    expect(pageFallbackDetail.markdown).toContain('# Web Skill');
    expect(pageFallbackDetail.markdown).toContain('Loaded directly from skills.sh page.');
  });

  it('在线 MCP 市场对齐 Kettu 主数据源（官方 MCP Registry v0.1 精选 + 搜索），并支持详情页与 GitHub README 拉取', async () => {
    clearMarketCacheForTests();
    const rscListPayload =
      '59:["$","$L56","6457",{"tool":{"id":6457,"name":"Context7","slug":"context7-1","description":"Up-to-date docs for LLMs","category":"Learning & Documentation","categorySlug":"learning-documentation","github_stars":65791,"npm_package":"@upstash/context7-mcp","owner":{"name":"upstash"}},"rank":1}]\n' +
      '60:["$","$L56","8888",{"tool":{"id":8888,"name":"Firecrawl","slug":"firecrawl","description":"Scrape any website into markdown","category":"Web Scraping","categorySlug":"web-scraping-data-collection","github_stars":18500,"owner":{"name":"mendableai"}},"rank":2}]';
    const leaderboardHtml = `<html><head><title>MCP Market</title></head><body><script>self.__next_f.push([1,${JSON.stringify(rscListPayload)}])</script></body></html>`;

    const parsedHtml = parseMcpMarketHtml(leaderboardHtml);
    expect(parsedHtml.items).toHaveLength(2);
    expect(parsedHtml.items[0]).toMatchObject({
      id: 'context7-1',
      name: 'Context7',
      slug: 'context7-1',
      marketUrl: 'https://mcpmarket.com/zh/server/context7-1',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@upstash/context7-mcp'],
      stars: 65791,
      author: 'upstash',
      npmPackage: '@upstash/context7-mcp',
    });

    const detailRsc =
      '58:["$","$L5e",null,{"entityName":"Firecrawl","shareUrl":"https://mcpmarket.com/zh/server/firecrawl","githubUrl":"https://github.com/mendableai/firecrawl-mcp-server","npmUrl":"https://www.npmjs.com/package/firecrawl-mcp"}]';
    const detailHtml =
      `<html><head>` +
      `<script type="application/ld+json">${JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'SoftwareApplication',
        name: 'Firecrawl',
        description: 'Official Firecrawl MCP server for web scraping.',
        url: 'https://firecrawl.dev',
        featureList: ['Scrape URL', 'Crawl Site'],
      })}</script>` +
      `</head><body><script>self.__next_f.push([1,${JSON.stringify(detailRsc)}])</script></body></html>`;

    const readmeMd =
      '# Firecrawl MCP\n\nConfigure your agent:\n\n```json\n{\n  "mcpServers": {\n    "firecrawl": {\n      "command": "npx",\n      "args": ["-y", "firecrawl-mcp"],\n      "env": { "FIRECRAWL_API_KEY": "fc-xxx" }\n    }\n  }\n}\n```\n';

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/v0.1/servers/io.github.github%2Fgithub-mcp-server/versions/latest')) {
        return new Response(
          JSON.stringify({
            server: {
              name: 'io.github.github/github-mcp-server',
              description: 'Official GitHub MCP server',
              version: '1.0.0',
              remotes: [{ type: 'streamable-http', url: 'https://api.githubcopilot.com/mcp/' }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v0.1/servers/com.figma.mcp%2Fmcp/versions/latest')) {
        return new Response(
          JSON.stringify({
            server: {
              name: 'com.figma.mcp/mcp',
              description: 'Figma remote',
              version: '1.0.0',
              remotes: [{ type: 'streamable-http', url: 'https://mcp.figma.com/mcp' }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://mcpmarket.com/zh/server/firecrawl') {
        return new Response(detailHtml, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (url === 'https://raw.githubusercontent.com/mendableai/firecrawl-mcp-server/HEAD/README.md') {
        return new Response(readmeMd, { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      return new Response('not found', { status: 404 });
    };

    const online = await fetchOnlineMcpMarket({ force: true, fetchImpl: mockFetch });
    expect(online.source).toBe('online');
    expect(online.items[0]).toMatchObject({
      id: 'io.github.github/github-mcp-server',
      name: 'GitHub',
      brand: 'github',
      isOfficial: true,
      url: 'https://api.githubcopilot.com/mcp/',
    });
    const figma = online.items.find((it) => it.id === 'com.figma.mcp/mcp');
    expect(figma).toMatchObject({
      name: 'Figma',
      brand: 'figma',
      isOfficial: true,
      url: 'https://mcp.figma.com/mcp',
    });

    const detail = await fetchMcpMarketDetail({
      id: 'firecrawl',
      name: 'Firecrawl',
      slug: 'firecrawl',
      marketUrl: 'https://mcpmarket.com/zh/server/firecrawl',
      transport: 'stdio',
      needsConfig: true,
      fetchImpl: mockFetch,
    });
    expect(detail.repositoryUrl).toBe('https://github.com/mendableai/firecrawl-mcp-server');
    expect(detail.npmPackage).toBe('firecrawl-mcp');
    expect(detail.websiteUrl).toBe('https://firecrawl.dev');
    expect(detail.features).toEqual(['Scrape URL', 'Crawl Site']);
    expect(detail.command).toBe('npx');
    expect(detail.args).toEqual(['-y', 'firecrawl-mcp']);
    expect(detail.installCommand).toBe('npx -y firecrawl-mcp');
    expect(detail.markdown).toContain('# Firecrawl MCP');
  });

  it('在线 MCP 市场合并官方精选与 Registry 社区分页目录，避免泛称 slug 冲突并规避短词 422', async () => {
    clearMarketCacheForTests();

    const parsedPage = parseMcpRegistryPage({
      servers: [
        {
          server: {
            name: 'ac.inference.sh/mcp',
            title: 'inference.sh',
            description: 'Run AI models via MCP',
            remotes: [{ type: 'streamable-http', url: 'https://api.inference.sh/mcp' }],
          },
          _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
        },
        {
          server: {
            name: 'ai.clawfetch/mcp',
            description: 'Fetch web pages cleanly',
            remotes: [{ type: 'streamable-http', url: 'https://clawfetch.ai/mcp' }],
          },
          _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
        },
        {
          server: {
            name: 'org.deleted/mcp',
            description: 'Should be skipped',
            remotes: [{ type: 'streamable-http', url: 'https://deleted.example.com/mcp' }],
          },
          _meta: { 'io.modelcontextprotocol.registry/official': { status: 'deleted', isLatest: true } },
        },
      ],
      metadata: { nextCursor: 'cursor-page-2' },
    });
    expect(parsedPage.items.map((item) => item.id)).toEqual(['ac.inference.sh/mcp', 'ai.clawfetch/mcp']);
    expect(parsedPage.items[1]?.name).toBe('clawfetch.ai');
    expect(parsedPage.nextCursor).toBe('cursor-page-2');

    const requestedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes('/v0.1/servers/io.github.github%2Fgithub-mcp-server/versions/latest')) {
        return new Response(
          JSON.stringify({
            server: {
              name: 'io.github.github/github-mcp-server',
              description: 'Official GitHub MCP',
              remotes: [{ type: 'streamable-http', url: 'https://api.githubcopilot.com/mcp/' }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v0.1/servers?') && url.includes('cursor=cursor-page-2')) {
        return new Response(
          JSON.stringify({
            servers: [
              {
                server: {
                  name: 'dev.second/page-tool',
                  title: 'Second Page Tool',
                  description: 'Loaded from page 2',
                  remotes: [{ type: 'streamable-http', url: 'https://second.dev/mcp' }],
                },
              },
            ],
            metadata: {},
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v0.1/servers?')) {
        return new Response(
          JSON.stringify({
            servers: [
              {
                server: {
                  name: 'ac.inference.sh/mcp',
                  title: 'inference.sh',
                  description: 'Community MCP page 1',
                  remotes: [{ type: 'streamable-http', url: 'https://api.inference.sh/mcp' }],
                },
              },
            ],
            metadata: { nextCursor: 'cursor-page-2' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const first = await fetchOnlineMcpMarket({ force: true, fetchImpl: mockFetch });
    expect(first.source).toBe('online');
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBe('cursor-page-2');
    expect(first.items.some((item) => item.id === 'io.github.github/github-mcp-server' && item.isOfficial)).toBe(true);
    expect(first.items.some((item) => item.id === 'ac.inference.sh/mcp' && !item.isOfficial)).toBe(true);

    // 游标加载下一页
    const page2 = await fetchOnlineMcpMarket({ cursor: 'cursor-page-2', fetchImpl: mockFetch });
    expect(page2.items.map((item) => item.id)).toEqual(['page-tool']);
    expect(page2.hasMore).toBe(false);

    // 少于 3 字符的短搜索在本地目录过滤，不向 Registry 发会触发 422 的 search 请求
    const beforeShortSearch = requestedUrls.length;
    const shortSearch = await fetchOnlineMcpMarket({ query: 'pg', fetchImpl: mockFetch });
    expect(requestedUrls.length).toBe(beforeShortSearch);
    expect(shortSearch.items.some((item) => item.id === 'io.github.timescale/pg-aiguide')).toBe(true);
  });

  it('在线技能市场默认对齐 Kettu 12 仓库清单并遵守 read/skip 过滤规则与发布者元信息', async () => {
    clearMarketCacheForTests();
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/repos/openai/skills/git/trees/main')) {
        return new Response(
          JSON.stringify({
            tree: [
              { type: 'blob', path: 'skills/.curated/gh-fix-ci/SKILL.md' },
              { type: 'blob', path: 'skills/.curated/figma-implement/SKILL.md' },
              { type: 'blob', path: 'skills/.system/hidden-sys/SKILL.md' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/repos/trailofbits/skills/git/trees/main')) {
        return new Response(
          JSON.stringify({
            tree: [{ type: 'blob', path: 'plugins/security/skills/audit-deps/SKILL.md' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('raw.githubusercontent.com/openai/skills/main/skills/.curated/gh-fix-ci/SKILL.md')) {
        return new Response('---\nname: gh-fix-ci\ndescription: Fix failing GitHub Actions CI\n---\n', { status: 200 });
      }
      if (url.includes('raw.githubusercontent.com/trailofbits/skills/main/plugins/security/skills/audit-deps/SKILL.md')) {
        return new Response('---\nname: audit-deps\ndescription: Security audit dependencies\n---\n', { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const res = await fetchOnlineSkillMarket({ force: true, fetchImpl: mockFetch });
    expect(res.source).toBe('online');
    const names = res.items.map((it) => it.name);
    expect(names).toContain('gh-fix-ci');
    expect(names).toContain('audit-deps');
    // skip 规则排除 figma*，点目录排除 .system
    expect(names).not.toContain('figma-implement');
    expect(names).not.toContain('hidden-sys');
    expect(res.items.find((it) => it.name === 'gh-fix-ci')).toMatchObject({
      repo: 'openai/skills',
      publisher: 'OpenAI',
      isOfficial: true,
    });
    expect(res.items.find((it) => it.name === 'audit-deps')).toMatchObject({
      repo: 'trailofbits/skills',
      publisher: 'Trail of Bits',
      isOfficial: true,
    });
  });

  it('mcpServersForBackend 在 agents 为空数组时默认对所有智能体（含自定义底层）生效', () => {
    const servers = parseMcpServersSetting([
      { id: 'context7', name: 'Context7', transport: 'http', url: 'https://mcp.context7.com/mcp', enabled: true, agents: [] },
      { id: 'disabled-one', name: 'Disabled', transport: 'http', url: 'https://mcp.example.com/mcp', enabled: false, agents: [] },
    ]);
    expect(mcpServersForBackend(servers, 'dsh').map((s) => s.id)).toEqual(['context7']);
    expect(mcpServersForBackend(servers, 'claude').map((s) => s.id)).toEqual(['context7']);
    expect(mcpServersForBackend(servers, 'custom-acp').map((s) => s.id)).toEqual(['context7']);
  });

  it('安全防护：拒绝 URL/ref 中的 --upload-pack 与非法引用、阻止符号链接目录逃逸与循环、支持并发 stageSkillsForBackend', async () => {
    // 1. P0-6: GitHub/GitLab URL 提取的 ref 与显式 ref 均拒绝以 - 开头、空白、控制字符、..、非法 URL 编码
    expect(() => parseGitSkillSource('https://github.com/org/repo/tree/--upload-pack=evil/skills')).toThrow(/Invalid git ref/u);
    expect(() => parseGitSkillSource('https://github.com/org/repo/tree/%2d%2dupload-pack%3devil/skills')).toThrow(/Invalid git ref/u);
    expect(() => parseGitSkillSource('https://gitlab.com/org/repo/-/tree/--upload-pack=evil/skills')).toThrow(/Invalid git ref/u);
    expect(() => parseGitSkillSource('https://github.com/org/repo/tree/main..evil/skills')).toThrow(/Invalid git ref/u);
    expect(() => parseGitSkillSource('https://github.com/org/repo/tree/%E0%A4%A/skills')).toThrow(/Invalid URL encoding/u);
    expect(() => parseGitSkillSource('https://github.com/org/repo', 'bad ref')).toThrow(/Invalid git ref/u);

    // 2. P0-7: 技能目录内符号链接指向仓外目录时不得拷贝仓外文件，循环链接不死循环
    const root = await makeTempDir('hd-skill-sec-');
    const outsideDir = await makeTempDir('hd-skill-outside-');
    await writeFile(join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8');
    const repoDir = join(root, 'repo');
    const skillDir = join(repoDir, 'skills', 'safe-skill');
    await mkdir(join(skillDir, 'nested'), { recursive: true });
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: safe-skill\ndescription: Security test skill\n---\n\nHello.\n',
      'utf8',
    );
    await writeFile(join(skillDir, 'nested', 'ok.txt'), 'ok', 'utf8');
    await symlink(outsideDir, join(skillDir, 'escape-dir'));
    await symlink(skillDir, join(skillDir, 'nested', 'self-loop'));
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const storageRoot = join(root, 'storage');
    await installSkillsFromGit({ storageRoot, repoUrl: repoDir, selectedSubpaths: ['skills/safe-skill'] });
    const installedDir = join(storageRoot, 'skills', 'installed', 'safe-skill');
    expect(existsSync(join(installedDir, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(installedDir, 'escape-dir', 'secret.txt'))).toBe(false);

    // 3. P1-8: 并发 stageSkillsForBackend（共享目标与 per-launch launchDir）不得产生 EISDIR/ENOENT 竞争报错
    const installed = await loadInstalledSkills(storageRoot);
    const sharedResults = await Promise.all(
      Array.from({ length: 8 }, () => stageSkillsForBackend(storageRoot, 'dsh', installed)),
    );
    for (const res of sharedResults) {
      expect(existsSync(join(res.skillsDir, 'safe-skill', 'SKILL.md'))).toBe(true);
    }

    const launchResults = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        stageSkillsForBackend(storageRoot, 'dsh', installed, {
          launchDir: join(storageRoot, 'runtime', 'launches', `concurrent-${i}`),
        }),
      ),
    );
    const bundleDirs = new Set(launchResults.map((r) => r.bundleDir));
    expect(bundleDirs.size).toBe(6);
    for (const res of launchResults) {
      expect(existsSync(join(res.skillsDir, 'safe-skill', 'SKILL.md'))).toBe(true);
    }
  });

  it('安全防护：Skill 与 MCP 市场详情接口阻止 SSRF 非官方域名请求', async () => {
    const requestedUrls: string[] = [];
    const spyFetch = async (input: string | URL | Request): Promise<Response> => {
      requestedUrls.push(String(input));
      return new Response('<html></html>', { status: 404 });
    };

    await fetchSkillMarketDetail({
      id: 'evil-skill',
      name: 'evil-skill',
      repo: 'not-a-gh-repo',
      url: 'http://169.254.169.254/latest/meta-data/',
      force: true,
      fetchImpl: spyFetch as typeof fetch,
    });
    expect(requestedUrls.some((u) => u.includes('169.254.169.254'))).toBe(false);

    requestedUrls.length = 0;
    await fetchMcpMarketDetail({
      id: 'evil-mcp',
      name: 'evil-mcp',
      slug: 'non-empty-slug',
      marketUrl: 'http://169.254.169.254/latest/meta-data/',
      transport: 'http',
      force: true,
      fetchImpl: spyFetch as typeof fetch,
    });
    expect(requestedUrls.some((u) => u.includes('169.254.169.254'))).toBe(false);
  });
});
