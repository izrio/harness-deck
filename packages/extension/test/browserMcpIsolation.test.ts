import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserState, HostToWebview, McpServerConfig } from '@harness-deck/shared';
import {
  BUILTIN_BROWSER_MCP_ID,
  BUILTIN_BROWSER_MCP_NAME,
  BrowserMcpServer,
  buildBrowserSessionScope,
  buildBuiltinBrowserMcpConfig,
} from '../src/browser/BrowserMcpServer.ts';
import type { EmbeddedBrowserManager } from '../src/browser/EmbeddedBrowserManager.ts';
import { CLAUDE_PROFILE, PI_PROFILE } from '../src/backend/profiles.ts';
import { prepareBackendLaunch, withBrowserSessionScope } from '../src/extensions/mcpService.ts';
import { createTerminalBrowserModule } from '../src/host/modules/terminalBrowserModule.ts';
import type { HostPlatform } from '../src/host/HostPlatform.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createMockBrowser(tabId: string, initialUrl = 'about:blank'): EmbeddedBrowserManager & {
  readonly navigatedUrls: string[];
  setMockUrl: (url: string) => void;
} {
  let url = initialUrl;
  let title = tabId;
  let status: BrowserState['status'] = initialUrl === 'about:blank' ? 'stopped' : 'running';
  let aiEnabled = true;
  let mcpUrl: string | undefined;
  let ownerSession: string | undefined;
  const navigatedUrls: string[] = [];

  const mock = {
    navigatedUrls,
    setMockUrl: (next: string) => {
      url = next;
      status = 'running';
    },
    isAiEnabled: () => aiEnabled,
    setAiEnabled: (v: boolean) => {
      aiEnabled = v;
    },
    setMcpUrl: (next: string | undefined) => {
      mcpUrl = next;
    },
    getOwnerSession: () => ownerSession,
    setOwnerSession: (next: string | undefined) => {
      ownerSession = next;
    },
    getSelectedElementSummary: () => undefined,
    getState: (): BrowserState => ({
      tabId,
      ...(ownerSession ? { ownerSession } : {}),
      status,
      url,
      title,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      viewportWidth: 1024,
      viewportHeight: 720,
      viewportPreset: 'responsive',
      aiEnabled,
      ...(mcpUrl ? { mcpUrl } : {}),
      consoleLogs: [],
    }),
    aiNavigate: async (targetUrl: string) => {
      navigatedUrls.push(targetUrl);
      url = targetUrl;
      title = `Title(${targetUrl})`;
      status = 'running';
      return { url, title };
    },
    stop: vi.fn(async () => {
      status = 'stopped';
    }),
    dispose: vi.fn(async () => {
      status = 'stopped';
    }),
  };
  return mock as unknown as EmbeddedBrowserManager & {
    readonly navigatedUrls: string[];
    setMockUrl: (url: string) => void;
  };
}

async function rpcCall(
  url: string,
  token: string,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Promise<{ result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean }; error?: { message: string } }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(extraHeaders ?? {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
  });
  return (await res.json()) as {
    result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
    error?: { message: string };
  };
}

describe('多会话独立浏览器 MCP 隔离', () => {
  it('buildBrowserSessionScope 与 withBrowserSessionScope 正确生成并注入会话隔离作用域', () => {
    const scopeA = buildBrowserSessionScope('claude', 'sess-a');
    const scopeB = buildBrowserSessionScope('claude', 'sess-b');
    expect(scopeA).toBe('session-claude-sess-a');
    expect(scopeB).toBe('session-claude-sess-b');
    expect(scopeA).not.toBe(scopeB);

    // 超长会话 ID 使用哈希防碰撞
    const long1 = buildBrowserSessionScope('claude', 'very-long-session-identifier-with-shared-prefix-111111111111');
    const long2 = buildBrowserSessionScope('claude', 'very-long-session-identifier-with-shared-prefix-222222222222');
    expect(long1).not.toBe(long2);

    const stdioServer = buildBuiltinBrowserMcpConfig({
      mcpUrl: 'http://127.0.0.1:9999/mcp',
      token: 'tok',
      bridgeScriptPath: '/tmp/bridge.cjs',
      agents: ['claude'],
    });
    const scopedStdio = withBrowserSessionScope(stdioServer, scopeA);
    expect(scopedStdio.env?.HALO_BROWSER_SESSION_ID).toBe(scopeA);

    const httpServer = buildBuiltinBrowserMcpConfig({
      mcpUrl: 'http://127.0.0.1:9999/mcp',
      token: 'tok',
      agents: ['claude'],
    });
    const scopedHttp = withBrowserSessionScope(httpServer, scopeB);
    expect(scopedHttp.url).toBe(`http://127.0.0.1:9999/mcp?session=${encodeURIComponent(scopeB)}`);
    expect(scopedHttp.headers?.['X-Halo-Browser-Session']).toBe(scopeB);

    // 非浏览器 MCP 不受影响
    const other: McpServerConfig = {
      id: 'other',
      name: 'other',
      transport: 'stdio',
      command: 'node',
      args: [],
      enabled: true,
      agents: ['claude'],
    };
    expect(withBrowserSessionScope(other, scopeA)).toBe(other);
  });

  it('BrowserMcpServer 按 X-Halo-Browser-Session / ?session= / tabId 路由到各自独立浏览器实例，并支持新建/列举/关闭标签', async () => {
    const instances = new Map<string, ReturnType<typeof createMockBrowser>>();
    let seq = 0;
    const ensure = (id: string) => {
      let inst = instances.get(id);
      if (!inst) {
        inst = createMockBrowser(id);
        instances.set(id, inst);
      }
      return inst;
    };

    const server = new BrowserMcpServer({
      resolveBrowser: (scopeId) => {
        const tabId = scopeId?.trim() || 'browser';
        return { tabId, browser: ensure(tabId) };
      },
      createIsolatedBrowser: (opts) => {
        seq += 1;
        const tabId = opts?.label ? `browser-${opts.label}-${seq}` : `browser-ai-${seq}`;
        return { tabId, browser: ensure(tabId) };
      },
      listBrowsers: () =>
        [...instances.entries()].map(([tabId, mgr]) => {
          const st = mgr.getState();
          return { tabId, active: tabId === 'browser', status: st.status, url: st.url, title: st.title };
        }),
      closeBrowser: async (tabId) => {
        const mgr = instances.get(tabId);
        if (!mgr) return false;
        instances.delete(tabId);
        await mgr.dispose();
        return true;
      },
    });

    const url = await server.ensureStarted();
    try {
      // 会话 A 与会话 B 通过 Header 并发操作各自独立浏览器，互不覆盖
      const navA = await rpcCall(
        url,
        server.token,
        { method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: 'http://localhost:3000/login' } } },
        { 'X-Halo-Browser-Session': 'session-claude-a' },
      );
      const navB = await rpcCall(
        url,
        server.token,
        { method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: 'http://localhost:3000/checkout' } } },
        { 'X-Halo-Browser-Session': 'session-claude-b' },
      );

      expect(JSON.parse(navA.result?.content?.[0]?.text ?? '{}')).toMatchObject({
        tabId: 'session-claude-a',
        url: 'http://localhost:3000/login',
      });
      expect(JSON.parse(navB.result?.content?.[0]?.text ?? '{}')).toMatchObject({
        tabId: 'session-claude-b',
        url: 'http://localhost:3000/checkout',
      });

      // 通过 ?session= 查询参数路由会话 C
      await rpcCall(`${url}?session=session-pi-c`, server.token, {
        method: 'tools/call',
        params: { name: 'browser_navigate', arguments: { url: 'http://localhost:3000/settings' } },
      });

      // 各会话查询 browser_status 各自看到自己的 URL，绝不串页
      const stA = await rpcCall(
        url,
        server.token,
        { method: 'tools/call', params: { name: 'browser_status', arguments: {} } },
        { 'X-Halo-Browser-Session': 'session-claude-a' },
      );
      const stB = await rpcCall(
        url,
        server.token,
        { method: 'tools/call', params: { name: 'browser_status', arguments: {} } },
        { 'X-Halo-Browser-Session': 'session-claude-b' },
      );
      expect(JSON.parse(stA.result?.content?.[0]?.text ?? '{}').url).toBe('http://localhost:3000/login');
      expect(JSON.parse(stB.result?.content?.[0]?.text ?? '{}').url).toBe('http://localhost:3000/checkout');

      // browser_new_tab 创建额外独立标签，browser_list_tabs 列出全部，browser_close_tab 关闭指定标签
      const created = await rpcCall(
        url,
        server.token,
        {
          method: 'tools/call',
          params: { name: 'browser_new_tab', arguments: { label: 'admin', url: 'http://localhost:3000/admin' } },
        },
        { 'X-Halo-Browser-Session': 'session-claude-a' },
      );
      const createdJson = JSON.parse(created.result?.content?.[0]?.text ?? '{}') as { tabId: string; url: string };
      expect(createdJson.tabId).toBe('browser-admin-1');
      expect(createdJson.url).toBe('http://localhost:3000/admin');

      const listed = await rpcCall(
        url,
        server.token,
        { method: 'tools/call', params: { name: 'browser_list_tabs', arguments: {} } },
        { 'X-Halo-Browser-Session': 'session-claude-a' },
      );
      const listedJson = JSON.parse(listed.result?.content?.[0]?.text ?? '{}') as {
        currentTabId: string;
        tabs: Array<{ tabId: string }>;
      };
      expect(listedJson.currentTabId).toBe('session-claude-a');
      expect(listedJson.tabs.map((t) => t.tabId)).toEqual(
        expect.arrayContaining(['session-claude-a', 'session-claude-b', 'session-pi-c', 'browser-admin-1']),
      );

      const closed = await rpcCall(url, server.token, {
        method: 'tools/call',
        params: { name: 'browser_close_tab', arguments: { tabId: 'browser-admin-1' } },
      });
      expect(JSON.parse(closed.result?.content?.[0]?.text ?? '{}')).toEqual({ ok: true, tabId: 'browser-admin-1' });
      expect(instances.has('browser-admin-1')).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('terminalBrowserModule 为多个并发会话分配互相隔离的 EmbeddedBrowserManager 实例，关闭标签后释放占用', async () => {
    const storageRoot = await makeTempDir('hd-term-browser-');
    const posted: HostToWebview[] = [];
    const globalMap = new Map<string, unknown>();
    const platform = {
      hostKind: 'vscode',
      extensionVersion: '0.31.0',
      storageRoot,
      globalState: {
        get: <T>(key: string) => globalMap.get(key) as T | undefined,
        update: async (key: string, value: unknown) => {
          globalMap.set(key, value);
        },
      },
      settings: {
        get: <T>(_key: string, defaultValue: T) => defaultValue,
        update: async () => undefined,
        getHttpProxy: () => undefined,
        onDidChange: () => () => undefined,
      },
      isWorkspaceTrusted: () => true,
      writeClipboard: async () => undefined,
    } as unknown as HostPlatform;

    const mod = createTerminalBrowserModule({
      platform,
      post: (msg) => posted.push(msg),
      log: () => undefined,
      getWorkspacePath: () => storageRoot,
      getActiveWorkspacePath: () => storageRoot,
      readRecentProjects: () => [],
      onBrowserAiToggled: () => undefined,
    });

    try {
      await mod.ensureBrowserMcpReady();

      // 会话 1 认领尚未被占用的默认浏览器标签（保留用户手动打开/选中的元素）
      const s1 = mod.resolveBrowserForSession('session-claude-1');
      expect(s1.tabId).toBe('browser');
      expect(s1.browser.getState().ownerSession).toBe('session-claude-1');

      // 会话 2 因默认标签已被会话 1 占用，自动获得完全独立的浏览器实例与 mcpUrl
      const s2 = mod.resolveBrowserForSession('session-claude-2');
      expect(s2.tabId).toBe('session-claude-2');
      expect(s2.browser).not.toBe(s1.browser);
      expect(s2.browser.getState().tabId).toBe('session-claude-2');
      expect(s2.browser.getState().ownerSession).toBe('session-claude-2');
      expect(s2.browser.getState().mcpUrl).toContain('session=session-claude-2');

      // 同一会话重复解析始终稳定回到自己的专属浏览器实例
      expect(mod.resolveBrowserForSession('session-claude-1').browser).toBe(s1.browser);
      expect(mod.resolveBrowserForSession('session-claude-2').browser).toBe(s2.browser);

      // 后台会话 2 的状态变化也会附带 tabId 推送到前端
      expect(posted.some((m) => m.type === 'browserState' && m.tabId === 'session-claude-2')).toBe(true);

      // 关闭会话 2 的标签后释放实例，不影响会话 1
      expect(await mod.closeBrowserTab('session-claude-2')).toBe(true);
      expect(mod.listBrowsers().map((b) => b.tabId)).toEqual(['browser']);
      expect(mod.resolveBrowserForSession('session-claude-1').browser).toBe(s1.browser);
    } finally {
      await mod.dispose();
    }
  });

  it('prepareBackendLaunch 为 Claude 与 Pi 按会话分别写入独立的 HALO_BROWSER_SESSION_ID', async () => {
    const storageRoot = await makeTempDir('hd-mcp-launch-');
    const browserMcp = buildBuiltinBrowserMcpConfig({
      mcpUrl: 'http://127.0.0.1:45678/mcp',
      token: 'secret',
      bridgeScriptPath: join(storageRoot, 'bridge.cjs'),
      agents: ['claude', 'pi'],
    });

    const claudeA = await prepareBackendLaunch({
      storageRoot,
      profile: CLAUDE_PROFILE,
      skills: [],
      mcpServers: [browserMcp],
      browserSessionId: 'session-claude-aaa',
    });
    const claudeB = await prepareBackendLaunch({
      storageRoot,
      profile: CLAUDE_PROFILE,
      skills: [],
      mcpServers: [browserMcp],
      browserSessionId: 'session-claude-bbb',
    });
    const piA = await prepareBackendLaunch({
      storageRoot,
      profile: PI_PROFILE,
      skills: [],
      mcpServers: [browserMcp],
      browserSessionId: 'session-pi-ccc',
    });

    try {
      const idxA = claudeA.extraArgs.indexOf('--mcp-config');
      const idxB = claudeB.extraArgs.indexOf('--mcp-config');
      expect(idxA).toBeGreaterThanOrEqual(0);
      expect(idxB).toBeGreaterThanOrEqual(0);
      const jsonA = JSON.parse(await readFile(claudeA.extraArgs[idxA + 1]!, 'utf8')) as {
        mcpServers: Record<string, { env?: Record<string, string> }>;
      };
      const jsonB = JSON.parse(await readFile(claudeB.extraArgs[idxB + 1]!, 'utf8')) as {
        mcpServers: Record<string, { env?: Record<string, string> }>;
      };
      expect(jsonA.mcpServers[BUILTIN_BROWSER_MCP_NAME]?.env?.HALO_BROWSER_SESSION_ID).toBe('session-claude-aaa');
      expect(jsonB.mcpServers[BUILTIN_BROWSER_MCP_NAME]?.env?.HALO_BROWSER_SESSION_ID).toBe('session-claude-bbb');
      expect(claudeA.mcpServers.find((s) => s.id === BUILTIN_BROWSER_MCP_ID)?.env?.HALO_BROWSER_SESSION_ID).toBe(
        'session-claude-aaa',
      );

      const piExtIdx = piA.extraArgs.indexOf('--extension');
      expect(piExtIdx).toBeGreaterThanOrEqual(0);
      const piScript = await readFile(piA.extraArgs[piExtIdx + 1]!, 'utf8');
      expect(piScript).toContain('session-pi-ccc');
    } finally {
      await Promise.all([claudeA.cleanup?.(), claudeB.cleanup?.(), piA.cleanup?.()]);
    }
  });

  it('GET /health 严格只读且不调用 resolveBrowser 懒创建或抢占会话，Bearer 鉴权拒绝错误 token', async () => {
    const resolveBrowser = vi.fn(() => ({ tabId: 'browser', browser: createMockBrowser('browser') }));
    const server = new BrowserMcpServer({
      resolveBrowser,
      listBrowsers: () => [{ tabId: 'browser', active: true, status: 'stopped', url: 'about:blank', title: 'browser' }],
    });
    const url = await server.ensureStarted();
    const baseUrl = url.replace(/\/mcp$/u, '');
    try {
      const healthRes = await fetch(`${baseUrl}/health?session=probe-attacker`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ ok: true, tabCount: 1 });
      expect(resolveBrowser).not.toHaveBeenCalled();

      const badAuth = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(badAuth.status).toBe(401);
    } finally {
      await server.stop();
    }
  });
});
