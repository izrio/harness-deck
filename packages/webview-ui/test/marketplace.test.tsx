// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import type { HostSnapshot, HostToWebview } from '@harness-deck/shared';
import { App } from '../src/App.tsx';
import * as store from '../src/store.ts';

const posted: unknown[] = [];

function baseSnapshot(): HostSnapshot {
  return {
    runtime: { kind: 'connected', version: '0.2.2', newerThanTested: false },
    connection: 'connected',
    sessions: [],
    tabs: { items: [], active: '' },
    session: { title: '新对话', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
    items: [],
    models: { options: [] },
    interactions: [],
    permissions: { options: [] },
    workspace: { dirtyFiles: 0 },
    context: { pinned: [], includeActiveByDefault: true },
    commands: [],
    backends: {
      active: 'dsh',
      items: [
        { id: 'dsh', name: 'DeepSeek', kind: 'dsh', available: true, builtin: true, running: true },
        { id: 'claude', name: 'Claude Code', kind: 'claude', available: true, builtin: true },
        { id: 'opencode', name: 'OpenCode', kind: 'acp', available: true, builtin: false },
        { id: 'zcode', name: 'ZCode', kind: 'zcode', available: true, builtin: true },
      ],
    },
    extensions: {
      skills: { items: [] },
      mcp: { servers: [] },
    },
    appearance: { theme: 'system', preset: 'default' },
    locale: 'zh',
  };
}

const host = (message: HostToWebview) => act(() => store.applyHostMessage(message));

function openAddMenu(): void {
  const trigger = screen.getByTestId('market-add-btn');
  trigger.focus();
  fireEvent.keyDown(trigger, { key: 'Enter' });
}

beforeAll(() => {
  (globalThis as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  });
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => (callback(0), 0)) as typeof requestAnimationFrame;
  Element.prototype.scrollIntoView ??= () => undefined;
});

afterEach(() => {
  cleanup();
  store.resetStoreForTests();
  posted.length = 0;
});

describe('工作台 · 市场模块（对齐 Kettu Marketplace）', () => {
  it('发现空间支持精选/技能/MCP 分区浏览、类型筛选、搜索计数、排序、详情弹窗与一键安装', async () => {
    render(createElement(App));
    host({ type: 'snapshot', payload: baseSnapshot() });

    fireEvent.click(screen.getByTestId('workbench-tab-marketplace'));
    expect(await screen.findByTestId('marketplace-view', {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByTestId('marketplace-discover')).toBeTruthy();

    // 进入发现空间自动拉取 skills.sh 与 MCP Registry 在线目录
    expect(posted).toContainEqual({ type: 'fetchSkillMarket', payload: {} });
    expect(posted).toContainEqual({ type: 'fetchMcpMarket', payload: {} });

    // 默认「全部」视图展示精选、热门技能与 MCP 服务器三个分区
    expect(screen.getByTestId('market-section-featured')).toBeTruthy();
    expect(screen.getByTestId('market-section-skills')).toBeTruthy();
    expect(screen.getByTestId('market-section-mcp')).toBeTruthy();

    // 注入在线技能与 MCP 市场数据
    host({
      type: 'extensions',
      payload: {
        skills: {
          items: [],
          market: {
            source: 'online',
            updatedAt: Date.now(),
            items: [
              {
                id: 'anthropic:mcp-builder',
                name: 'mcp-builder',
                repo: 'anthropics/skills',
                ref: 'main',
                subpath: 'skills/mcp-builder',
                category: 'dev',
                description: 'Build MCP servers cleanly',
                isOfficial: true,
                installs: 25000,
              },
            ],
          },
        },
        mcp: {
          servers: [],
          market: {
            source: 'online',
            updatedAt: Date.now(),
            items: [
              {
                id: 'io.github.upstash/context7',
                name: 'Context7',
                transport: 'http',
                url: 'https://mcp.context7.com/mcp',
                category: 'dev',
                description: 'Up-to-date docs for any library',
                author: 'upstash',
              },
            ],
          },
        },
      },
    });

    // 切到「技能」筛选芯片：不展示「在线 / 内置精选」来源标识，支持刷新、排序与分类
    fireEvent.click(screen.getByTestId('market-kind-chip-skills'));
    expect(screen.queryByTestId('skill-market-source')).toBeNull();
    fireEvent.click(screen.getByTestId('skill-market-refresh'));
    expect(posted).toContainEqual({ type: 'fetchSkillMarket', payload: { force: true } });

    fireEvent.click(screen.getByTestId('skill-market-sort-trending'));
    expect(posted).toContainEqual({ type: 'fetchSkillMarket', payload: { sort: 'trending' } });

    // 点击技能卡片打开详情弹窗，再点击安装
    fireEvent.click(screen.getByTestId('skill-market-card-anthropic:mcp-builder'));
    expect(screen.getByTestId('skill-market-detail-dialog')).toBeTruthy();
    expect(posted).toContainEqual({
      type: 'fetchSkillMarketDetail',
      payload: expect.objectContaining({
        id: 'anthropic:mcp-builder',
        name: 'mcp-builder',
        repo: 'anthropics/skills',
      }),
    });
    host({
      type: 'skillMarketDetail',
      payload: {
        id: 'anthropic:mcp-builder',
        name: 'mcp-builder',
        repo: 'anthropics/skills',
        ref: 'main',
        subpath: 'skills/mcp-builder',
        skillId: 'mcp-builder',
        url: 'https://skills.sh/anthropics/skills/mcp-builder',
        repoUrl: 'https://github.com/anthropics/skills',
        description: 'Build MCP servers cleanly',
        markdown: '# MCP Builder\n\nStep-by-step instructions.',
        installs: 25000,
        isOfficial: true,
        installCommand: 'npx skills add anthropics/skills --skill mcp-builder',
      },
    });
    expect(screen.getByTestId('skill-market-detail-body').textContent).toContain('Step-by-step instructions.');
    fireEvent.click(screen.getByTestId('skill-detail-install'));
    expect(posted).toContainEqual({
      type: 'installGitSkills',
      payload: expect.objectContaining({
        repoUrl: 'https://github.com/anthropics/skills',
        subpath: 'skills/mcp-builder',
      }),
    });
    fireEvent.keyDown(document, { key: 'Escape' });

    // 切到「MCP 服务器」芯片并一键安装无须配置的远程 MCP
    fireEvent.click(screen.getByTestId('market-kind-chip-mcp'));
    expect(screen.queryByTestId('mcp-market-source')).toBeNull();
    fireEvent.click(screen.getByTestId('mcp-market-install-io.github.upstash/context7'));
    expect(posted).toContainEqual({
      type: 'upsertMcpServer',
      payload: expect.objectContaining({
        id: 'io.github.upstash/context7',
        name: 'Context7',
        transport: 'http',
        url: 'https://mcp.context7.com/mcp',
      }),
    });
  });

  it('添加下拉菜单支持从 Git 扫描安装技能、添加/粘贴 JSON MCP 与本机导入', async () => {
    render(createElement(App));
    host({ type: 'snapshot', payload: baseSnapshot() });
    fireEvent.click(screen.getByTestId('workbench-tab-marketplace'));
    await screen.findByTestId('market-add-btn', {}, { timeout: 5000 });

    // 1. 添加菜单 -> 来自 GitHub 的技能 -> 扫描并安装
    openAddMenu();
    fireEvent.click(await screen.findByTestId('market-add-skill-git'));
    expect(screen.getByTestId('skill-install-dialog')).toBeTruthy();
    fireEvent.change(screen.getByTestId('skill-repo-url'), { target: { value: 'anthropics/skills' } });
    fireEvent.click(screen.getByTestId('skill-scan-btn'));
    expect(posted).toContainEqual({
      type: 'scanGitSkills',
      payload: { repoUrl: 'anthropics/skills' },
    });
    host({
      type: 'extensions',
      payload: {
        skills: {
          items: [],
          scanned: {
            repoUrl: 'https://github.com/anthropics/skills.git',
            ref: 'main',
            skills: [{ name: 'frontend-design', description: 'UI', subpath: 'skills/frontend-design' }],
          },
        },
        mcp: { servers: [] },
      },
    });
    fireEvent.click(screen.getByTestId('skill-install-submit'));
    expect(posted).toContainEqual({
      type: 'installGitSkills',
      payload: {
        repoUrl: 'anthropics/skills',
        selectedSubpaths: ['skills/frontend-design'],
      },
    });
    host({
      type: 'extensions',
      payload: {
        skills: {
          items: [
            {
              id: 'skill-1',
              name: 'frontend-design',
              description: 'UI',
              enabled: true,
              skillMdPath: '/skills/frontend-design/SKILL.md',
              repoUrl: 'https://github.com/anthropics/skills.git',
              ref: 'main',
              subpath: 'skills/frontend-design',
              installedAt: Date.now(),
              updatedAt: Date.now(),
            },
          ],
          installing: false,
        },
        mcp: { servers: [] },
      },
    });

    // 2. 添加菜单 -> MCP 服务器 -> JSON 粘贴并保存
    openAddMenu();
    fireEvent.click(await screen.findByTestId('market-add-mcp'));
    expect(screen.getByTestId('mcp-form-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('mcp-paste-json-toggle'));
    fireEvent.change(screen.getByTestId('mcp-paste-json-input'), {
      target: {
        value: JSON.stringify({
          mcpServers: {
            filesystem: {
              command: 'npx',
              args: ['-y', '@modelcontextprotocol/server-filesystem', '/repo'],
            },
          },
        }),
      },
    });
    fireEvent.click(screen.getByTestId('mcp-paste-json-apply'));
    fireEvent.click(screen.getByTestId('mcp-form-save'));
    expect(posted).toContainEqual({
      type: 'upsertMcpServer',
      payload: expect.objectContaining({
        name: 'filesystem',
        transport: 'stdio',
        command: 'npx',
        agents: [],
      }),
    });

    // 切到已安装空间：展示分组行列表且不渲染按智能体勾选栏
    fireEvent.click(screen.getByTestId('market-space-installed'));
    expect(screen.getByTestId('skill-item-skill-1')).toBeTruthy();
    expect(screen.getByTestId('mcp-server-filesystem')).toBeTruthy();
    expect(screen.queryByTestId('skill-agent-skill-1-dsh')).toBeNull();
    expect(screen.queryByTestId('mcp-agent-filesystem-dsh')).toBeNull();
  });

  it('已安装空间置顶展示需要处理的 MCP、自动探测状态与可展开工具列表，且侧边栏显示待处理提醒点', async () => {
    render(createElement(App));
    host({
      type: 'snapshot',
      payload: {
        ...baseSnapshot(),
        extensions: {
          skills: { items: [] },
          mcp: {
            servers: [
              {
                id: 'torna',
                name: 'torna',
                transport: 'http',
                url: 'http://mcp.example.test/mcp',
                enabled: true,
                agents: ['dsh', 'claude'],
              },
            ],
          },
        },
      },
    });
    posted.length = 0;

    fireEvent.click(screen.getByTestId('workbench-tab-marketplace'));
    fireEvent.click(await screen.findByTestId('market-space-installed'));

    // 进入已安装空间自动对已启用且未检测的 MCP 发起探测
    expect(posted).toContainEqual({ type: 'probeMcpServers', payload: {} });

    // 推送已连接与工具列表
    host({
      type: 'extensions',
      payload: {
        skills: { items: [] },
        mcp: {
          servers: store.getState().extensions.mcp.servers,
          statuses: {
            torna: {
              status: 'connected',
              latencyMs: 42,
              tools: [
                { name: 'get_doc', description: '获取接口文档详情', inputParams: ['docId*', 'format'] },
                { name: 'list_modules', description: '列出模块' },
              ],
            },
          },
        },
      },
    });

    expect(screen.getByTestId('mcp-status-torna').getAttribute('data-status')).toBe('connected');
    fireEvent.click(screen.getByTestId('mcp-tools-toggle-torna'));
    expect(screen.getByTestId('mcp-tools-panel-torna').textContent).toContain('get_doc');

    // 推送错误状态：侧边栏出现橙点、已安装分段出现角标、顶部出现「需要处理」区块
    host({
      type: 'extensions',
      payload: {
        skills: { items: [] },
        mcp: {
          servers: store.getState().extensions.mcp.servers,
          statuses: {
            torna: {
              status: 'error',
              error: 'HTTP 401: Unauthorized',
            },
          },
        },
      },
    });

    expect(screen.getByTestId('marketplace-attention-dot')).toBeTruthy();
    expect(screen.getByTestId('market-attention-count').textContent).toBe('1');
    expect(screen.getByTestId('marketplace-attention-section')).toBeTruthy();
    expect(screen.getByTestId('mcp-error-torna').textContent).toContain('HTTP 401');
  });

  it('每个技能和 MCP 服务器渲染各自的专属图标块（品牌标志 / 已知技能专属色块 / 语义兜底图标）', async () => {
    render(createElement(App));
    host({ type: 'snapshot', payload: baseSnapshot() });
    fireEvent.click(screen.getByTestId('workbench-tab-marketplace'));

    // 切到 MCP 列表：GitHub / Figma 渲染品牌 SVG 标志，Context7 渲染专属语义图标块
    fireEvent.click(await screen.findByTestId('market-kind-chip-mcp'));
    const githubTile = screen
      .getByTestId('mcp-market-card-io.github.github/github-mcp-server')
      .querySelector('[data-testid="market-item-tile"]');
    expect(githubTile?.getAttribute('data-tile-kind')).toBe('brand');
    const figmaTile = screen
      .getByTestId('mcp-market-card-com.figma.mcp/mcp')
      .querySelector('[data-testid="market-item-tile"]');
    expect(figmaTile?.getAttribute('data-tile-kind')).toBe('brand');
    const context7Tile = screen
      .getByTestId('mcp-market-card-io.github.upstash/context7')
      .querySelector('[data-testid="market-item-tile"]');
    expect(context7Tile?.getAttribute('data-tile-kind')).toBe('glyph');

    // 切到技能列表：pdf 渲染已知技能专属色块，vercel-labs 仓库技能渲染 Vercel 品牌标志
    fireEvent.click(screen.getByTestId('market-kind-chip-skills'));
    const pdfTile = screen
      .getByTestId('skill-market-card-anthropic:pdf')
      .querySelector('[data-testid="market-item-tile"]');
    expect(pdfTile?.getAttribute('data-tile-kind')).toBe('skill-known');
    const vercelSkillTile = screen
      .getByTestId('skill-market-card-vercel:vercel-react-best-practices')
      .querySelector('[data-testid="market-item-tile"]');
    expect(vercelSkillTile?.getAttribute('data-tile-kind')).toBe('brand');
  });

  it('MCP 发现页分区展示「官方精选」与「MCP 注册表与社区」，并支持游标分页加载更多', async () => {
    render(createElement(App));
    host({ type: 'snapshot', payload: baseSnapshot() });
    fireEvent.click(screen.getByTestId('workbench-tab-marketplace'));
    fireEvent.click(await screen.findByTestId('market-kind-chip-mcp'));

    host({
      type: 'extensions',
      payload: {
        skills: { items: [] },
        mcp: {
          servers: [],
          market: {
            source: 'online',
            hasMore: true,
            nextCursor: 'cursor-next-48',
            items: [
              {
                id: 'io.github.github/github-mcp-server',
                name: 'GitHub',
                brand: 'github',
                author: 'GitHub',
                isOfficial: true,
                transport: 'http',
                url: 'https://api.githubcopilot.com/mcp/',
                category: 'dev',
                description: 'Official GitHub MCP',
              },
              {
                id: 'ac.inference.sh/mcp',
                name: 'inference.sh',
                author: 'inference.sh',
                transport: 'http',
                url: 'https://api.inference.sh/mcp',
                category: 'dev',
                description: 'Run AI models via MCP',
              },
            ],
          },
        },
      },
    });

    expect(screen.getByTestId('mcp-section-official')).toBeTruthy();
    expect(screen.getByTestId('mcp-section-registry')).toBeTruthy();
    expect(screen.getByTestId('mcp-market-card-ac.inference.sh/mcp')).toBeTruthy();

    posted.length = 0;
    fireEvent.click(screen.getByTestId('mcp-market-load-more'));
    expect(posted).toContainEqual({
      type: 'fetchMcpMarket',
      payload: { cursor: 'cursor-next-48' },
    });
  });
});
