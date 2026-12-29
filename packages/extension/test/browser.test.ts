import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CdpClient, type CdpSocketLike } from '../src/browser/CdpClient.ts';
import { ScreencastPipeline } from '../src/browser/screencastPipeline.ts';
import {
  EmbeddedBrowserManager,
  type BrowserFramePayload,
  Utf8LineChunkDecoder,
  buildChromiumLaunchArgs,
  discoverBrowserExecutable,
  formatChromiumEarlyExitError,
  isChromiumProfileInUseExit,
  normalizeBrowserUrl,
  resolveChromiumUserDataDir,
  selectDebuggablePageTarget,
} from '../src/browser/EmbeddedBrowserManager.ts';
import {
  cdpPropertyDescriptorsToProperties,
  cdpRemoteObjectToArg,
  extractCompletionTarget,
  extractConsoleTable,
  extractStackFrames,
  formatConsoleArgs,
  sanitizeConsoleCss,
} from '../src/browser/consoleFormat.ts';
import {
  BrowserMcpServer,
  BUILTIN_BROWSER_MCP_ID,
  BUILTIN_BROWSER_MCP_NAME,
  buildBuiltinBrowserMcpConfig,
  ensureBrowserMcpBridgeScript,
} from '../src/browser/BrowserMcpServer.ts';
import { computeLayoutGapRects } from '../src/browser/domInspect.ts';
import {
  buildStableSelector,
  isInheritedCssProperty,
  isSensitiveInputDescriptor,
  isStableClassName,
  parseCdpMatchedStyles,
  type StableSelectorElementLike,
} from '../src/browser/domInspect.ts';

class FakeSocket extends EventEmitter implements CdpSocketLike {
  readyState = 1; // OPEN
  readonly sent: string[] = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }
}

describe('EmbeddedBrowser & BrowserMcpServer', () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('normalizeBrowserUrl 正确补全协议并拦截危险协议', () => {
    expect(normalizeBrowserUrl('')).toBe('about:blank');
    expect(normalizeBrowserUrl('about:blank')).toBe('about:blank');
    expect(normalizeBrowserUrl('localhost:5173')).toBe('http://localhost:5173');
    expect(normalizeBrowserUrl('localhost:5173?tab=1')).toBe('http://localhost:5173?tab=1');
    expect(normalizeBrowserUrl('localhost:5173#section')).toBe('http://localhost:5173#section');
    expect(normalizeBrowserUrl('127.0.0.1:3000/app')).toBe('http://127.0.0.1:3000/app');
    expect(normalizeBrowserUrl('example.com/docs')).toBe('https://example.com/docs');
    expect(normalizeBrowserUrl('https://github.com')).toBe('https://github.com');
    expect(() => normalizeBrowserUrl('javascript:alert(1)')).toThrow(/Unsupported URL scheme/u);
    expect(() => normalizeBrowserUrl('file:///etc/passwd')).toThrow(/Unsupported URL scheme/u);
  });

  it('resolveChromiumUserDataDir 在 WSL2 启动 Windows 浏览器时避开 \\\\wsl.localhost 9P 路径并落到 Windows NTFS 盘符', () => {
    // 1. 普通 Linux 原生浏览器直接使用 storageRoot/browser-profile
    const nativeLinux = resolveChromiumUserDataDir('/home/u/.halo', '/usr/bin/chromium', {
      platform: 'linux',
    });
    expect(nativeLinux).toEqual({
      linuxDir: '/home/u/.halo/browser-profile',
      arg: '/home/u/.halo/browser-profile',
      isWslWinExe: false,
    });

    // 2. WSL2 + Windows chrome.exe 且 storageRoot 在 Linux ext4（wslpath 返回 \\wsl.localhost\...）：必须改用 Windows NTFS 目录
    const wslExt4 = resolveChromiumUserDataDir(
      '/home/u/.vscode-server/data/User/globalStorage/izrio.harness-deck',
      '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe',
      {
        platform: 'linux',
        env: {},
        toWinPath: () => '\\\\wsl.localhost\\Ubuntu\\home\\u\\.vscode-server\\browser-profile',
        probeWinEnv: (name) => (name === 'LOCALAPPDATA' ? 'C:\\Users\\alice\\AppData\\Local' : undefined),
      },
    );
    expect(wslExt4.isWslWinExe).toBe(true);
    expect(wslExt4.arg).toMatch(/^C:\\Users\\alice\\AppData\\Local\\Halo\\browser-profile-[0-9a-f]{12}$/u);
    expect(wslExt4.arg).not.toContain('wsl.localhost');
    expect(wslExt4.linuxDir).toMatch(/^\/mnt\/c\/Users\/alice\/AppData\/Local\/Halo\/browser-profile-[0-9a-f]{12}$/u);

    // 3. WSL2 + Windows chrome.exe 且 storageRoot 本身已在 /mnt/d/... 盘符：直接复用该 NTFS 路径
    const wslDrive = resolveChromiumUserDataDir(
      '/mnt/d/work/halo',
      '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe',
      {
        platform: 'linux',
        toWinPath: () => 'D:\\work\\halo\\browser-profile',
      },
    );
    expect(wslDrive).toEqual({
      linuxDir: '/mnt/d/work/halo/browser-profile',
      arg: 'D:\\work\\halo\\browser-profile',
      isWslWinExe: true,
    });

    // 4. 指定 profileSuffix 时为 Linux 与 WSL2 NTFS 回退路径追加独立槽位后缀
    const nativeFallback = resolveChromiumUserDataDir('/home/u/.halo', '/usr/bin/chromium', {
      platform: 'linux',
      profileSuffix: 'slot-2',
    });
    expect(nativeFallback).toEqual({
      linuxDir: '/home/u/.halo/browser-profile-slot-2',
      arg: '/home/u/.halo/browser-profile-slot-2',
      isWslWinExe: false,
    });

    const wslFallback = resolveChromiumUserDataDir(
      '/home/u/.vscode-server/data/User/globalStorage/izrio.harness-deck',
      '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe',
      {
        platform: 'linux',
        env: {},
        profileSuffix: 'slot-2',
        toWinPath: () => '\\\\wsl.localhost\\Ubuntu\\home\\u\\.vscode-server\\browser-profile-slot-2',
        probeWinEnv: (name) => (name === 'LOCALAPPDATA' ? 'C:\\Users\\alice\\AppData\\Local' : undefined),
      },
    );
    expect(wslFallback.arg).toMatch(/^C:\\Users\\alice\\AppData\\Local\\Halo\\browser-profile-[0-9a-f]{12}-slot-2$/u);
    expect(wslFallback.linuxDir).toMatch(
      /^\/mnt\/c\/Users\/alice\/AppData\/Local\/Halo\/browser-profile-[0-9a-f]{12}-slot-2$/u,
    );
  });

  it('discoverBrowserExecutable 在 WSL2 优先原生 Linux/Playwright 浏览器，仅在 WSL2 回退 Windows .exe，并格式化 MZ/ENOEXEC 报错', () => {
    const winChrome = '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe';
    const pwChrome = '/home/u/.cache/ms-playwright/chromium-1200/chrome-linux/chrome';

    // 1. WSL2 下同时存在 Playwright Linux Chromium 与 Windows chrome.exe：优先选择 Linux 原生 Playwright 浏览器
    expect(
      discoverBrowserExecutable({
        platform: 'linux',
        env: { WSL_DISTRO_NAME: 'Ubuntu-22.04' },
        home: '/home/u',
        isWsl: true,
        exists: (p) => p === winChrome || p === pwChrome,
        findInPath: () => undefined,
        findPlaywright: () => pwChrome,
      }),
    ).toBe(pwChrome);

    // 2. WSL2 下不存在 Linux 浏览器时，回退到 Windows chrome.exe
    expect(
      discoverBrowserExecutable({
        platform: 'linux',
        env: { WSL_DISTRO_NAME: 'Ubuntu-22.04' },
        home: '/home/u',
        isWsl: true,
        exists: (p) => p === winChrome,
        findInPath: () => undefined,
        findPlaywright: () => undefined,
      }),
    ).toBe(winChrome);

    // 3. 非 WSL 普通 Linux 即使挂载了 /mnt/c 也不误选 Windows chrome.exe
    expect(
      discoverBrowserExecutable({
        platform: 'linux',
        env: {},
        home: '/home/u',
        isWsl: false,
        exists: (p) => p === winChrome,
        findInPath: () => undefined,
        findPlaywright: () => undefined,
      }),
    ).toBeUndefined();

    // 4. formatChromiumEarlyExitError 将 /bin/sh 执行 PE 产生的 MZ 乱码报错转为可读排错提示
    const formatted = formatChromiumEarlyExitError(
      2,
      null,
      `${winChrome}: 1: MZx@: not found\n${winChrome}: 3: Syntax error: word unexpected (expecting ")")`,
      winChrome,
    );
    expect(formatted).toContain('WSL2 无法启动 Windows 浏览器');
    expect(formatted).toContain('WSLInterop');

    // 5. 识别 Chromium code=21 / ProcessSingleton 配置目录占用错误并格式化可读提示
    expect(isChromiumProfileInUseExit(21, null, '')).toBe(true);
    expect(isChromiumProfileInUseExit(1, null, 'The profile appears to be in use by another Chromium process')).toBe(
      true,
    );
    expect(isChromiumProfileInUseExit(21, 'SIGTERM', '')).toBe(false);
    expect(isChromiumProfileInUseExit(1, null, 'other error')).toBe(false);

    const profileBusyMsg = formatChromiumEarlyExitError(21, null, '', winChrome);
    expect(profileBusyMsg).toContain('浏览器配置目录已被其他实例占用');
    expect(profileBusyMsg).toContain('code=21');
    expect(formatChromiumEarlyExitError(1, null, '', '/usr/bin/chromium')).toBe(
      'Browser exited early (code=1, signal=null)',
    );
  });

  it('CdpClient 支持请求响应匹配、事件订阅与断连清理', async () => {
    let fake!: FakeSocket;
    const connectPromise = CdpClient.connect('ws://127.0.0.1:9222/devtools/page/1', {
      socketFactory: () => {
        fake = new FakeSocket();
        queueMicrotask(() => fake.emit('open'));
        return fake;
      },
    });
    const client = await connectPromise;
    expect(client.connected).toBe(true);

    const events: Record<string, unknown>[] = [];
    client.on('Page.loadEventFired', (params) => events.push(params));

    const callPromise = client.send<{ frameId: string }>('Page.navigate', { url: 'http://localhost:5173' });
    const req = JSON.parse(fake.sent[0]!) as { id: number; method: string; params: { url: string } };
    expect(req.method).toBe('Page.navigate');
    expect(req.params.url).toBe('http://localhost:5173');

    fake.emit('message', JSON.stringify({ id: req.id, result: { frameId: 'f1' } }));
    await expect(callPromise).resolves.toEqual({ frameId: 'f1' });

    fake.emit('message', JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 123 } }));
    expect(events).toEqual([{ timestamp: 123 }]);

    const pendingAfterClose = client.send('Runtime.evaluate', { expression: '1+1' });
    fake.close();
    await expect(pendingAfterClose).rejects.toThrow(/CDP connection closed/u);
    expect(client.connected).toBe(false);
  });

  it('BrowserMcpServer 校验 Bearer Token、暴露完整工具目录并支持 stdio 桥接脚本端到端调用', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'hd-browser-mcp-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const manager = new EmbeddedBrowserManager({
      storageRoot: tmpRoot,
      onStateChange: () => undefined,
      onFrame: () => undefined,
    });
    const server = new BrowserMcpServer(manager, { version: '0.14.0' });
    cleanups.push(async () => {
      await server.stop();
      await manager.dispose();
    });

    const mcpUrl = await server.ensureStarted();
    expect(mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);
    expect(manager.getState().mcpUrl).toBe(mcpUrl);

    // 1. 无 Token 返回 401
    const unauth = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(unauth.status).toBe(401);

    // 2. 带正确 Token 可调用 initialize / tools/list / tools/call(browser_status)
    const rpc = async (body: Record<string, unknown>) => {
      const res = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${server.token}`,
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    };

    const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(BUILTIN_BROWSER_MCP_NAME).toBe('halo-browser');
    const initResult = init.result as { serverInfo: { name: string }; instructions?: string };
    expect(initResult.serverInfo.name).toBe(BUILTIN_BROWSER_MCP_NAME);
    expect(initResult.instructions).toContain('halo-browser');

    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (list.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    expect(tools).toEqual(
      expect.arrayContaining([
        'browser_status',
        'browser_navigate',
        'browser_snapshot',
        'browser_click',
        'browser_type',
        'browser_screenshot',
        'browser_evaluate',
        'browser_console',
      ]),
    );

    const statusCall = await rpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'browser_status', arguments: {} },
    });
    const statusText = (statusCall.result as { content: { text: string }[] }).content[0]!.text;
    expect(JSON.parse(statusText)).toMatchObject({ status: 'stopped', url: 'about:blank' });

    // 3. 关闭 AI 开关后工具调用返回明确 isError 提示
    manager.setAiEnabled(false);
    const disabledCall = await rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'browser_status', arguments: {} },
    });
    expect((disabledCall.result as { isError?: boolean }).isError).toBe(true);
    manager.setAiEnabled(true);

    // 4. 验证 stdio 桥接脚本可被任意 MCP 客户端拉起并完成 JSON-RPC 往返
    const bridgePath = await ensureBrowserMcpBridgeScript(tmpRoot);
    const mcpConfig = buildBuiltinBrowserMcpConfig({
      mcpUrl,
      token: server.token,
      bridgeScriptPath: bridgePath,
      nodeCommand: process.execPath,
      agents: ['dsh', 'claude'],
    });
    expect(mcpConfig.id).toBe(BUILTIN_BROWSER_MCP_ID);
    expect(mcpConfig.transport).toBe('stdio');

    const child = spawn(mcpConfig.command!, [...(mcpConfig.args ?? [])], {
      env: { ...process.env, ...(mcpConfig.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    cleanups.push(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    });

    const responseLine = await new Promise<string>((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          resolve(buf.slice(0, nl));
        }
      });
      child.once('error', reject);
      child.once('exit', (code) => {
        if (!buf.includes('\n')) reject(new Error(`stdio bridge exited early (code=${String(code)})`));
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' })}\n`);
      child.stdin.end();
    });
    expect(JSON.parse(responseLine)).toEqual({ jsonrpc: '2.0', id: 99, result: {} });
  });

  it('EmbeddedBrowserManager 按真实 DPR 启动高清推流，并在切换地址与同文档哈希跳转时重启推流并推送无损 PNG 帧', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'hd-browser-nav-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    let currentUrl = 'about:blank';
    let currentTitle = '';
    const calls: { method: string; params?: Record<string, unknown> }[] = [];
    let socket!: FakeSocket;

    const origConnect = CdpClient.connect.bind(CdpClient);
    const spy = vi.spyOn(CdpClient, 'connect').mockImplementation(async (wsUrl) => {
      return origConnect(wsUrl, {
        socketFactory: () => {
          socket = new FakeSocket();
          const origSend = socket.send.bind(socket);
          socket.send = (raw: string) => {
            origSend(raw);
            const msg = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown> };
            calls.push({ method: msg.method, ...(msg.params ? { params: msg.params } : {}) });
            queueMicrotask(() => {
              if (msg.method === 'Page.navigate') {
                const targetUrl = String(msg.params?.url ?? '');
                const sameDoc = targetUrl.includes('#') && targetUrl.split('#')[0] === currentUrl.split('#')[0];
                currentUrl = targetUrl;
                currentTitle = sameDoc ? 'Hash Page' : `Title for ${targetUrl}`;
                socket.emit(
                  'message',
                  JSON.stringify({
                    id: msg.id,
                    result: sameDoc ? { frameId: 'f1' } : { frameId: 'f1', loaderId: 'l1' },
                  }),
                );
                if (!sameDoc) {
                  socket.emit('message', JSON.stringify({ method: 'Page.loadEventFired', params: {} }));
                }
                return;
              }
              if (msg.method === 'Page.getNavigationHistory') {
                socket.emit(
                  'message',
                  JSON.stringify({
                    id: msg.id,
                    result: { currentIndex: 0, entries: [{ id: 1, url: currentUrl, title: currentTitle }] },
                  }),
                );
                return;
              }
              if (msg.method === 'Page.captureScreenshot') {
                socket.emit('message', JSON.stringify({ id: msg.id, result: { data: `frame:${currentUrl}` } }));
                return;
              }
              socket.emit('message', JSON.stringify({ id: msg.id, result: {} }));
            });
          };
          queueMicrotask(() => socket.emit('open'));
          return socket;
        },
      });
    });
    cleanups.push(() => spy.mockRestore());

    const frames: BrowserFramePayload[] = [];
    const manager = new EmbeddedBrowserManager({
      storageRoot: tmpRoot,
      onStateChange: () => undefined,
      onFrame: (f) => frames.push(f),
    });
    cleanups.push(() => manager.dispose());

    // 1. 以 DPR=2 启动并打开第一个地址
    const launched = await manager.launch({
      cdpUrl: 'ws://127.0.0.1:9222/devtools/page/1',
      url: 'http://localhost:5173',
      width: 600,
      height: 400,
      deviceScaleFactor: 2,
    });
    expect(launched.status).toBe('running');
    expect(launched.url).toBe('http://localhost:5173');

    const metricsCall = calls.find((c) => c.method === 'Emulation.setDeviceMetricsOverride');
    expect(metricsCall?.params).toMatchObject({
      width: 600,
      height: 400,
      screenWidth: 600,
      screenHeight: 400,
      deviceScaleFactor: 2,
    });

    const screencastCall = calls.find((c) => c.method === 'Page.startScreencast');
    expect(screencastCall?.params).toMatchObject({
      format: 'png',
      maxWidth: 1200,
      maxHeight: 800,
    });

    // 2. 切换到新地址（跨域）：应重启 screencast 并抓取新页面 PNG 帧
    const screencastCountBefore = calls.filter((c) => c.method === 'Page.startScreencast').length;
    const navRes = await manager.navigate('https://example.com/next');
    expect(navRes.url).toBe('https://example.com/next');
    expect(navRes.title).toBe('Title for https://example.com/next');
    expect(calls.filter((c) => c.method === 'Page.startScreencast').length).toBeGreaterThan(screencastCountBefore);
    expect(manager.getLastFrame()).toMatchObject({
      data: 'frame:https://example.com/next',
      format: 'png',
    });

    // 3. 同文档 #hash 跳转（无 loaderId）：立即完成不卡 15 秒，并刷新画面
    const hashRes = await manager.navigate('https://example.com/next#details');
    expect(hashRes.url).toBe('https://example.com/next#details');
    expect(manager.getLastFrame()).toMatchObject({
      data: 'frame:https://example.com/next#details',
      format: 'png',
    });

    // 4. 网络事件捕获（requestWillBeSent / responseReceived / loadingFinished）与响应体读取
    socket.emit(
      'message',
      JSON.stringify({
        method: 'Network.requestWillBeSent',
        params: {
          requestId: 'req-1',
          type: 'Fetch',
          timestamp: 10.0,
          wallTime: 1700000000,
          request: {
            url: 'https://example.com/api/items',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            postData: '{"q":"halo"}',
          },
        },
      }),
    );
    socket.emit(
      'message',
      JSON.stringify({
        method: 'Network.responseReceived',
        params: {
          requestId: 'req-1',
          type: 'Fetch',
          response: {
            status: 200,
            statusText: 'OK',
            mimeType: 'application/json',
            headers: { 'content-type': 'application/json' },
          },
        },
      }),
    );
    socket.emit(
      'message',
      JSON.stringify({
        method: 'Network.loadingFinished',
        params: { requestId: 'req-1', timestamp: 10.125, encodedDataLength: 512 },
      }),
    );

    const netState = manager.getState().networkRequests ?? [];
    expect(netState).toHaveLength(1);
    expect(netState[0]).toMatchObject({
      requestId: 'req-1',
      method: 'POST',
      url: 'https://example.com/api/items',
      resourceType: 'Fetch',
      status: 200,
      encodedDataLength: 512,
      durationMs: 125,
      finished: true,
      postData: '{"q":"halo"}',
    });

    manager.clearNetwork();
    expect(manager.getState().networkRequests).toEqual([]);

    // 5. 剪贴板粘贴与拖选鼠标 buttons 透传
    await manager.pasteText('pasted text');
    expect(calls).toContainEqual({ method: 'Input.insertText', params: { text: 'pasted text' } });

    await manager.dispatchMouse({ action: 'move', x: 120, y: 80, buttons: 1 });
    expect(calls).toContainEqual({
      method: 'Input.dispatchMouseEvent',
      params: { type: 'mouseMoved', x: 120, y: 80, button: 'left', buttons: 1, clickCount: 0, modifiers: 0 },
    });
  });

  it('consoleFormat 正确处理 %s/%d/%c 占位符、安全样式消毒、表格、堆栈与补全目标提取', () => {
    expect(
      sanitizeConsoleCss('color: red; font-weight: bold; background-image: url(https://evil.test); position: fixed; padding: 2px 6px'),
    ).toEqual({
      color: 'red',
      fontWeight: 'bold',
      padding: '2px 6px',
    });
    expect(sanitizeConsoleCss('color: expression(alert(1))')).toBeUndefined();

    const formatted = formatConsoleArgs([
      { type: 'string', value: '%cHello %s #%d' },
      { type: 'string', value: 'color: #0ea5e9; font-weight: 600' },
      { type: 'string', value: 'Halo' },
      { type: 'number', value: 42.9, description: '42.9' },
    ]);
    expect(formatted.text).toBe('Hello Halo #42');
    expect(formatted.formatted).toEqual([
      { text: 'Hello ', style: { color: '#0ea5e9', fontWeight: '600' } },
      { text: 'Halo', style: { color: '#0ea5e9', fontWeight: '600' } },
      { text: ' #', style: { color: '#0ea5e9', fontWeight: '600' } },
      { text: '42', style: { color: '#0ea5e9', fontWeight: '600' } },
    ]);

    const tableArg = cdpRemoteObjectToArg({
      type: 'object',
      subtype: 'array',
      description: 'Array(2)',
      preview: {
        type: 'object',
        subtype: 'array',
        description: 'Array(2)',
        properties: [
          {
            name: '0',
            type: 'object',
            valuePreview: {
              type: 'object',
              properties: [
                { name: 'id', type: 'number', value: '1' },
                { name: 'name', type: 'string', value: 'alpha' },
              ],
            },
          },
          {
            name: '1',
            type: 'object',
            valuePreview: {
              type: 'object',
              properties: [
                { name: 'id', type: 'number', value: '2' },
                { name: 'name', type: 'string', value: 'beta' },
              ],
            },
          },
        ],
      },
    });
    expect(extractConsoleTable(tableArg)).toEqual({
      columns: ['(index)', 'id', 'name'],
      rows: [
        { '(index)': '0', id: '1', name: 'alpha' },
        { '(index)': '1', id: '2', name: 'beta' },
      ],
    });

    expect(
      extractStackFrames({
        callFrames: [{ functionName: 'onClick', url: 'https://example.com/app.js', lineNumber: 9, columnNumber: 4 }],
      }),
    ).toEqual([{ functionName: 'onClick', url: 'https://example.com/app.js', lineNumber: 10, columnNumber: 5 }]);

    const props = cdpPropertyDescriptorsToProperties(
      [{ name: 'count', value: { type: 'number', value: 3, description: '3' }, isOwn: true }],
      [{ name: '[[Prototype]]', value: { type: 'object', className: 'Object', description: 'Object', objectId: 'proto-1' } }],
    );
    expect(props).toEqual([
      { name: 'count', value: { type: 'number', value: 3, description: '3' }, isOwn: true },
      {
        name: '[[Prototype]]',
        value: { type: 'object', className: 'Object', description: 'Object', objectId: 'proto-1' },
        internal: true,
      },
    ]);

    expect(extractCompletionTarget('document.qu')).toEqual({ receiver: 'document', prefix: 'qu' });
    expect(extractCompletionTarget('$0.sty')).toEqual({ receiver: '$0', prefix: 'sty' });
    expect(extractCompletionTarget('doc')).toEqual({ prefix: 'doc' });
    expect(extractCompletionTarget('foo().bar')).toBeUndefined();
    expect(extractCompletionTarget('1.toFixed')).toBeUndefined();
  });

  it('EmbeddedBrowserManager 支持结构化控制台日志、分组/表格/Log.entryAdded、REPL $0 与属性懒加载及 preserveLog', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'hd-browser-console-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const calls: { method: string; params?: Record<string, unknown> }[] = [];
    let socket!: FakeSocket;

    const origConnect = CdpClient.connect.bind(CdpClient);
    const spy = vi.spyOn(CdpClient, 'connect').mockImplementation(async (wsUrl) => {
      return origConnect(wsUrl, {
        socketFactory: () => {
          socket = new FakeSocket();
          const origSend = socket.send.bind(socket);
          socket.send = (raw: string) => {
            origSend(raw);
            const msg = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown> };
            calls.push({ method: msg.method, ...(msg.params ? { params: msg.params } : {}) });
            queueMicrotask(() => {
              if (msg.method === 'Runtime.evaluate') {
                const expr = String(msg.params?.expression ?? '');
                if (msg.params?.throwOnSideEffect === true) {
                  socket.emit('message', JSON.stringify({ id: msg.id, result: { result: { type: 'object', value: ['querySelector', 'querySelectorAll'] } } }));
                  return;
                }
                socket.emit(
                  'message',
                  JSON.stringify({
                    id: msg.id,
                    result: {
                      result: {
                        type: 'object',
                        className: 'Object',
                        description: 'Object',
                        objectId: 'eval-obj-1',
                        preview: {
                          type: 'object',
                          properties: [{ name: 'ok', type: 'boolean', value: 'true' }],
                        },
                      },
                    },
                  }),
                );
                expect(expr).toContain('document.querySelector("#hero")');
                return;
              }
              if (msg.method === 'Runtime.getProperties') {
                socket.emit(
                  'message',
                  JSON.stringify({
                    id: msg.id,
                    result: {
                      result: [{ name: 'ok', value: { type: 'boolean', value: true, description: 'true' }, isOwn: true }],
                      internalProperties: [
                        { name: '[[Prototype]]', value: { type: 'object', description: 'Object', objectId: 'proto-1' } },
                      ],
                    },
                  }),
                );
                return;
              }
              if (msg.method === 'Page.captureScreenshot') {
                socket.emit('message', JSON.stringify({ id: msg.id, result: { data: 'ok' } }));
                return;
              }
              socket.emit('message', JSON.stringify({ id: msg.id, result: {} }));
            });
          };
          queueMicrotask(() => socket.emit('open'));
          return socket;
        },
      });
    });
    cleanups.push(() => spy.mockRestore());

    const manager = new EmbeddedBrowserManager({
      storageRoot: tmpRoot,
      onStateChange: () => undefined,
      onFrame: () => undefined,
    });
    cleanups.push(() => manager.dispose());

    await manager.launch({ cdpUrl: 'ws://127.0.0.1:9222/devtools/page/1' });
    expect(calls.some((c) => c.method === 'Log.enable')).toBe(true);

    // 1. 分组日志、debug、table 与 Log.entryAdded
    socket.emit(
      'message',
      JSON.stringify({
        method: 'Runtime.consoleAPICalled',
        params: {
          type: 'startGroupCollapsed',
          args: [{ type: 'string', value: 'Init Group' }],
          stackTrace: { callFrames: [{ functionName: 'boot', url: 'https://app.test/main.js', lineNumber: 4, columnNumber: 1 }] },
        },
      }),
    );
    socket.emit(
      'message',
      JSON.stringify({
        method: 'Runtime.consoleAPICalled',
        params: { type: 'debug', args: [{ type: 'string', value: 'trace detail' }] },
      }),
    );
    socket.emit(
      'message',
      JSON.stringify({
        method: 'Runtime.consoleAPICalled',
        params: { type: 'endGroup', args: [] },
      }),
    );
    socket.emit(
      'message',
      JSON.stringify({
        method: 'Log.entryAdded',
        params: { entry: { level: 'error', text: 'Failed to load resource: 404', url: 'https://app.test/missing.png', lineNumber: 0 } },
      }),
    );

    const logs = manager.getState().consoleLogs;
    expect(logs).toHaveLength(3);
    expect(logs[0]).toMatchObject({ kind: 'groupCollapsed', text: 'Init Group', source: { url: 'https://app.test/main.js', lineNumber: 5 } });
    expect(logs[1]).toMatchObject({ level: 'debug', text: 'trace detail', groupDepth: 1, parentGroupId: logs[0]!.groupId });
    expect(logs[2]).toMatchObject({ kind: 'browser', level: 'error', text: 'Failed to load resource: 404' });

    // 2. REPL 求值带 $0 与 Command Line API，并返回结构化 objectId
    await manager.evalConsole('({ ok: $0 !== null })', '#hero');
    const evalCall = calls.find((c) => c.method === 'Runtime.evaluate' && c.params?.includeCommandLineAPI === true);
    expect(evalCall?.params).toMatchObject({
      returnByValue: false,
      generatePreview: true,
      includeCommandLineAPI: true,
      replMode: true,
      objectGroup: 'halo-console',
    });
    const afterEval = manager.getState().consoleLogs;
    expect(afterEval.at(-2)).toMatchObject({ kind: 'command', text: '({ ok: $0 !== null })' });
    expect(afterEval.at(-1)).toMatchObject({
      kind: 'result',
      args: [expect.objectContaining({ objectId: 'eval-obj-1' })],
    });

    // 3. 懒加载对象属性 & 无副作用补全
    const objRes = await manager.getConsoleObject('eval-obj-1');
    expect(objRes.properties).toHaveLength(2);
    expect(objRes.properties?.[0]).toMatchObject({ name: 'ok', isOwn: true });

    const cmpRes = await manager.completeConsole('document.qu');
    expect(cmpRes).toEqual({ prefix: 'qu', items: ['querySelector', 'querySelectorAll'] });

    // 4. preserveLog = false 时导航自动清空；preserveLog = true 时保留并插入分隔消息
    socket.emit('message', JSON.stringify({ method: 'Page.frameNavigated', params: { frame: { url: 'https://app.test/page-a' } } }));
    expect(manager.getState().consoleLogs).toEqual([]);

    manager.setConsoleOptions({ preserveLog: true });
    expect(manager.getState().preserveConsoleLog).toBe(true);
    socket.emit(
      'message',
      JSON.stringify({ method: 'Runtime.consoleAPICalled', params: { type: 'log', args: [{ type: 'string', value: 'keep me' }] } }),
    );
    socket.emit('message', JSON.stringify({ method: 'Page.frameNavigated', params: { frame: { url: 'https://app.test/page-b' } } }));
    const preserved = manager.getState().consoleLogs;
    expect(preserved.map((l) => l.text)).toEqual(['keep me', 'Navigated to https://app.test/page-b']);
  });

  it('Utf8LineChunkDecoder 正确处理跨分片大帧、CRLF 与多字节 UTF-8 拆分', () => {
    const decoder = new Utf8LineChunkDecoder();
    const chinese = Buffer.from('{"text":"你好世界"}\r\n{"n":2}\npart', 'utf8');
    // 刻意在多字节中文字符中间切分
    const c1 = chinese.subarray(0, 11);
    const c2 = chinese.subarray(11, 21);
    const c3 = chinese.subarray(21);

    expect(decoder.push(c1)).toEqual([]);
    expect(decoder.push(c2)).toEqual([]);
    expect(decoder.push(c3)).toEqual(['{"text":"你好世界"}', '{"n":2}']);
    expect(decoder.push(Buffer.from('ial\n', 'utf8'))).toEqual(['partial']);
  });

  it('EmbeddedBrowserManager 支持帧背压双缓冲、去重、鼠标移动/滚轮合并与控制台状态推送防抖', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'hd-browser-perf-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    vi.useFakeTimers();
    cleanups.push(() => {
      vi.useRealTimers();
    });

    const calls: { id: number; method: string; params?: Record<string, unknown> }[] = [];
    const deferredMouseResponses: (() => void)[] = [];
    let socket!: FakeSocket;

    const origConnect = CdpClient.connect.bind(CdpClient);
    const spy = vi.spyOn(CdpClient, 'connect').mockImplementation(async (wsUrl) => {
      return origConnect(wsUrl, {
        socketFactory: () => {
          socket = new FakeSocket();
          const origSend = socket.send.bind(socket);
          socket.send = (raw: string) => {
            origSend(raw);
            const msg = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown> };
            calls.push(msg);
            if (msg.method === 'Input.dispatchMouseEvent') {
              deferredMouseResponses.push(() => {
                socket.emit('message', JSON.stringify({ id: msg.id, result: {} }));
              });
              return;
            }
            queueMicrotask(() => {
              if (msg.method === 'Page.captureScreenshot') {
                socket.emit('message', JSON.stringify({ id: msg.id, result: { data: 'init-frame' } }));
                return;
              }
              socket.emit('message', JSON.stringify({ id: msg.id, result: {} }));
            });
          };
          queueMicrotask(() => socket.emit('open'));
          return socket;
        },
      });
    });
    cleanups.push(() => spy.mockRestore());

    const frames: BrowserFramePayload[] = [];
    let stateEmitCount = 0;
    const manager = new EmbeddedBrowserManager({
      storageRoot: tmpRoot,
      onStateChange: () => {
        stateEmitCount += 1;
      },
      onFrame: (f) => frames.push(f),
    });
    cleanups.push(() => manager.dispose());

    await manager.launch({ cdpUrl: 'ws://127.0.0.1:9222/devtools/page/1' });
    // 激活 Webview 背压模式
    manager.ackFrame(Date.now());
    await vi.advanceTimersByTimeAsync(25);

    const framesBefore = frames.length;
    const acksBefore = calls.filter((c) => c.method === 'Page.screencastFrameAck').length;

    // 1. 连续推入 3 帧：第 1 帧立即发出并 ack CDP；第 2/3 帧在未收到 Webview ack 前被合并覆盖且暂缓 CDP ack
    socket.emit(
      'message',
      JSON.stringify({ method: 'Page.screencastFrame', params: { sessionId: 101, data: 'frame-1' } }),
    );
    socket.emit(
      'message',
      JSON.stringify({ method: 'Page.screencastFrame', params: { sessionId: 102, data: 'frame-2' } }),
    );
    socket.emit(
      'message',
      JSON.stringify({ method: 'Page.screencastFrame', params: { sessionId: 103, data: 'frame-3' } }),
    );

    expect(frames.length - framesBefore).toBe(1);
    expect(frames.at(-1)?.data).toBe('frame-1');
    // sessionId 101 已发出，102 被 103 取代时释放，103 仍在等待 Webview ack
    const ackIdsAfterBurst = calls
      .slice(acksBefore)
      .filter((c) => c.method === 'Page.screencastFrameAck')
      .map((c) => c.params?.sessionId);
    expect(ackIdsAfterBurst).toContain(101);
    expect(ackIdsAfterBurst).not.toContain(103);

    // 收到 Webview ack 后（超过最小帧间隔），跳过 frame-2 直接推送最新 frame-3 并释放 sessionId 103
    await vi.advanceTimersByTimeAsync(25);
    manager.ackFrame(Date.now());
    expect(frames.length - framesBefore).toBe(2);
    expect(frames.at(-1)?.data).toBe('frame-3');
    const ackIdsAfterRelease = calls
      .filter((c) => c.method === 'Page.screencastFrameAck')
      .map((c) => c.params?.sessionId);
    expect(ackIdsAfterRelease).toContain(103);

    // 完全相同的帧跳过重复推送，但仍 ack CDP
    await vi.advanceTimersByTimeAsync(25);
    manager.ackFrame(Date.now());
    socket.emit(
      'message',
      JSON.stringify({ method: 'Page.screencastFrame', params: { sessionId: 104, data: 'frame-3' } }),
    );
    expect(frames.length - framesBefore).toBe(2);
    expect(
      calls.some((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 104),
    ).toBe(true);

    // 2. 高频 wheel 在前一个 CDP 请求未返回时累加 delta，仅再补发 1 次合并后的请求
    const wheelP1 = manager.dispatchMouse({ action: 'wheel', x: 100, y: 100, deltaX: 0, deltaY: 40 });
    const wheelP2 = manager.dispatchMouse({ action: 'wheel', x: 110, y: 120, deltaX: 5, deltaY: 60 });
    const wheelP3 = manager.dispatchMouse({ action: 'wheel', x: 120, y: 130, deltaX: 10, deltaY: 80 });
    expect(deferredMouseResponses).toHaveLength(1);
    deferredMouseResponses.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    expect(deferredMouseResponses).toHaveLength(1);
    deferredMouseResponses.shift()!();
    await Promise.all([wheelP1, wheelP2, wheelP3]);

    const wheelCalls = calls.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mouseWheel');
    expect(wheelCalls).toHaveLength(2);
    expect(wheelCalls[1]?.params).toMatchObject({ x: 120, y: 130, deltaX: 15, deltaY: 140 });

    // 3. 高频 move 在前一个 CDP 请求未返回时仅保留最后坐标
    const moveP1 = manager.dispatchMouse({ action: 'move', x: 10, y: 10 });
    const moveP2 = manager.dispatchMouse({ action: 'move', x: 20, y: 20 });
    const moveP3 = manager.dispatchMouse({ action: 'move', x: 30, y: 40 });
    expect(deferredMouseResponses).toHaveLength(1);
    deferredMouseResponses.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    expect(deferredMouseResponses).toHaveLength(1);
    deferredMouseResponses.shift()!();
    await Promise.all([moveP1, moveP2, moveP3]);

    const moveCalls = calls.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mouseMoved');
    expect(moveCalls).toHaveLength(2);
    expect(moveCalls[1]?.params).toMatchObject({ x: 30, y: 40 });

    // 4. 突发 console 日志合并防抖推送状态，同时 getState() 同步可读全部日志
    const emitsBeforeConsole = stateEmitCount;
    for (let i = 0; i < 10; i += 1) {
      socket.emit(
        'message',
        JSON.stringify({
          method: 'Runtime.consoleAPICalled',
          params: { type: 'log', args: [{ type: 'string', value: `burst-${i}` }] },
        }),
      );
    }
    expect(manager.getState().consoleLogs.slice(-10).map((l) => l.text)).toContain('burst-9');
    expect(stateEmitCount).toBe(emitsBeforeConsole);
    await vi.advanceTimersByTimeAsync(150);
    expect(stateEmitCount).toBe(emitsBeforeConsole + 1);
  });

  it('启动时初始网址触发 ERR_CONNECTION_REFUSED 时保持浏览器运行、保留原地址并支持重试恢复', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'hd-browser-nav-fail-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    let refuseLocalhost = true;
    let socket!: FakeSocket;

    const origConnect = CdpClient.connect.bind(CdpClient);
    const spy = vi.spyOn(CdpClient, 'connect').mockImplementation(async (wsUrl) => {
      return origConnect(wsUrl, {
        socketFactory: () => {
          socket = new FakeSocket();
          const origSend = socket.send.bind(socket);
          socket.send = (raw: string) => {
            origSend(raw);
            const msg = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown> };
            queueMicrotask(() => {
              if (msg.method === 'Page.navigate') {
                const target = String(msg.params?.url ?? '');
                if (refuseLocalhost && target.includes('localhost:5173')) {
                  socket.emit(
                    'message',
                    JSON.stringify({ id: msg.id, result: { frameId: 'f1', errorText: 'net::ERR_CONNECTION_REFUSED' } }),
                  );
                  socket.emit(
                    'message',
                    JSON.stringify({ method: 'Page.frameNavigated', params: { frame: { url: 'chrome-error://chromewebdata/' } } }),
                  );
                  return;
                }
                socket.emit('message', JSON.stringify({ id: msg.id, result: { frameId: 'f1', loaderId: 'l-ok' } }));
                socket.emit('message', JSON.stringify({ method: 'Page.frameNavigated', params: { frame: { url: target } } }));
                socket.emit('message', JSON.stringify({ method: 'Page.loadEventFired', params: {} }));
                return;
              }
              if (msg.method === 'Page.getNavigationHistory') {
                const entryUrl = refuseLocalhost ? 'about:blank' : 'http://localhost:5173';
                socket.emit(
                  'message',
                  JSON.stringify({
                    id: msg.id,
                    result: { currentIndex: 0, entries: [{ id: 1, url: entryUrl, title: refuseLocalhost ? '' : 'Vite App' }] },
                  }),
                );
                return;
              }
              if (msg.method === 'Page.captureScreenshot') {
                socket.emit(
                  'message',
                  JSON.stringify({ id: msg.id, result: { data: refuseLocalhost ? 'err-frame' : 'ok-frame' } }),
                );
                return;
              }
              socket.emit('message', JSON.stringify({ id: msg.id, result: {} }));
            });
          };
          queueMicrotask(() => socket.emit('open'));
          return socket;
        },
      });
    });
    cleanups.push(() => spy.mockRestore());

    const manager = new EmbeddedBrowserManager({
      storageRoot: tmpRoot,
      onStateChange: () => undefined,
      onFrame: () => undefined,
    });
    cleanups.push(() => manager.dispose());

    // 1. 启动并访问未启动的 localhost:5173：浏览器必须保持 running，不销毁进程，不变成 chrome-error://，且已捕获画面帧
    const launched = await manager.launch({
      cdpUrl: 'ws://127.0.0.1:9222/devtools/page/1',
      url: 'http://localhost:5173',
    });
    expect(launched.status).toBe('running');
    expect(launched.url).toBe('http://localhost:5173');
    expect(launched.error).toContain('ERR_CONNECTION_REFUSED');
    expect(manager.getLastFrame()?.data).toBe('err-frame');

    // 2. 服务就绪后直接 reload 即可重新导航成功并清除错误状态
    refuseLocalhost = false;
    const reloaded = await manager.reload();
    expect(reloaded.url).toBe('http://localhost:5173');
    expect(reloaded.title).toBe('Vite App');
    expect(manager.getState().status).toBe('running');
    expect(manager.getState().error).toBeUndefined();
    expect(manager.getLastFrame()?.data).toBe('ok-frame');
  });

  it('parseCdpMatchedStyles 按 Chrome DevTools 优先级排序并标记被覆盖的 CSS 属性与继承规则', () => {
    const sheets = new Map<string, string>([
      ['s1', 'https://example.com/assets/app.css'],
      ['s2', 'https://example.com/assets/base.css'],
    ]);
    const rules = parseCdpMatchedStyles(
      {
        inlineStyle: {
          cssProperties: [
            { name: 'color', value: 'red', text: 'color: red;' },
          ],
        },
        matchedCSSRules: [
          {
            rule: {
              origin: 'user-agent',
              selectorList: { text: 'div' },
              style: {
                cssProperties: [{ name: 'display', value: 'block' }],
              },
            },
          },
          {
            rule: {
              styleSheetId: 's1',
              origin: 'regular',
              selectorList: { text: '.card' },
              style: {
                range: { startLine: 41 },
                cssProperties: [
                  { name: 'color', value: 'blue', text: 'color: blue;' },
                  { name: 'display', value: 'flex', text: 'display: flex;' },
                  { name: 'padding', value: '8px', important: true, text: 'padding: 8px !important;' },
                ],
              },
            },
          },
        ],
        inherited: [
          {
            matchedCSSRules: [
              {
                rule: {
                  styleSheetId: 's2',
                  origin: 'regular',
                  selectorList: { text: 'body' },
                  style: {
                    range: { startLine: 0 },
                    cssProperties: [
                      { name: 'color', value: 'green', important: true, text: 'color: green !important;' },
                      { name: 'font-size', value: '14px', text: 'font-size: 14px;' },
                      { name: 'margin', value: '0px', text: 'margin: 0px;' },
                      { name: '--brand', value: '#346bf1', text: '--brand: #346bf1;' },
                    ],
                  },
                },
              },
            ],
          },
        ],
      },
      sheets,
      ['html', 'body.home'],
    );

    // 顺序：element.style -> .card (app.css:42) -> div (user agent) -> inherited body (base.css:1)
    expect(rules.map((r) => r.selector)).toEqual(['element.style', '.card', 'div', 'body']);
    expect(rules[1]!.source).toBe('app.css:42');
    expect(rules[2]!.source).toBe('user agent stylesheet');
    expect(rules[3]!.inheritedFrom).toBe('body.home');

    // 元素自身声明始终优先于祖先继承的 !important：element.style 的 color 不被覆盖，祖先 body 的 color !important 被标记覆盖
    expect(rules[0]!.declarations.find((d) => d.name === 'color')?.overridden).toBeUndefined();
    expect(rules[1]!.declarations.find((d) => d.name === 'color')?.overridden).toBe(true);
    expect(rules[1]!.declarations.find((d) => d.name === 'display')?.overridden).toBeUndefined();
    expect(rules[2]!.declarations.find((d) => d.name === 'display')?.overridden).toBe(true);
    expect(rules[3]!.declarations.find((d) => d.name === 'color')?.overridden).toBe(true);

    // 继承规则仅保留可继承属性（color、font-size、--brand），不保留非继承属性 margin
    expect(rules[3]!.declarations.map((d) => d.name)).toEqual(['color', 'font-size', '--brand']);
    expect(isInheritedCssProperty('color')).toBe(true);
    expect(isInheritedCssProperty('--theme-bg')).toBe(true);
    expect(isInheritedCssProperty('margin')).toBe(false);
  });

  it('domInspect 稳定选择器保留 BEM 语义类并过滤哈希类，同时脱敏敏感输入字段', () => {
    expect(isStableClassName('quality-overview__body')).toBe(true);
    expect(isStableClassName('yun-page-container__content')).toBe(true);
    expect(isStableClassName('css-1a2b3c4')).toBe(false);
    expect(isStableClassName('Card__a9x2k1')).toBe(false);
    expect(isStableClassName('item-12345')).toBe(false);

    expect(isSensitiveInputDescriptor({ tag: 'input', type: 'password' })).toBe(true);
    expect(isSensitiveInputDescriptor({ tag: 'input', type: 'text', autocomplete: 'one-time-code' })).toBe(true);
    expect(isSensitiveInputDescriptor({ tag: 'input', type: 'text', name: 'api_key' })).toBe(true);
    expect(isSensitiveInputDescriptor({ tag: 'input', type: 'text', name: 'searchQuery' })).toBe(false);

    const body: StableSelectorElementLike = {
      tagName: 'BODY',
      parentElement: null,
      getAttribute: () => null,
    };
    const panel: StableSelectorElementLike = {
      tagName: 'DIV',
      classList: ['quality-overview__body', 'css-9f8e7d6'],
      parentElement: body,
      getAttribute: () => null,
    };
    const selector = buildStableSelector(panel, {
      querySelectorAll: (sel) => (sel === 'div.quality-overview__body' ? [panel] : []),
    });
    expect(selector).toBe('div.quality-overview__body');
  });

  it('BrowserMcpServer 暴露 browser_selected_element、在 browser_status/snapshot 返回选中区块并支持 browser_evaluate $0', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'hd-browser-sel-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    let socket!: FakeSocket;
    let lastEvalExpr = '';
    const sampleElement = {
      tag: 'div',
      classes: ['quality-overview__body'],
      selector: '#app-adminsubweb > div > div:nth-of-type(3)',
      stableSelector: 'div.quality-overview__body',
      label: 'div.quality-overview__body',
      role: 'region',
      accessibleName: '质量门禁概览',
      visibleText: '质量门禁状态 错误 新代码 1 失败 39 新代码问题',
      safeAttributes: { title: '质量门禁' },
      rect: { x: 490, y: 149, width: 743, height: 1262 },
      attributes: [{ name: 'class', value: 'quality-overview__body' }],
      inlineStyle: '',
      computedStyles: { display: 'block', 'max-width': '1200px' },
      outerHtml: '<div class="quality-overview__body">质量门禁状态 错误</div>',
      ancestors: [{ label: 'body', selector: 'body' }],
      children: [],
    };

    const origConnect = CdpClient.connect.bind(CdpClient);
    const spy = vi.spyOn(CdpClient, 'connect').mockImplementation(async (wsUrl) => {
      return origConnect(wsUrl, {
        socketFactory: () => {
          socket = new FakeSocket();
          const origSend = socket.send.bind(socket);
          socket.send = (raw: string) => {
            origSend(raw);
            const msg = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown> };
            queueMicrotask(() => {
              if (msg.method === 'Page.getNavigationHistory') {
                socket.emit(
                  'message',
                  JSON.stringify({
                    id: msg.id,
                    result: {
                      currentIndex: 0,
                      entries: [{ id: 1, url: 'http://localhost:5005/quality/dashboard', title: '质量总览' }],
                    },
                  }),
                );
                return;
              }
              if (msg.method === 'Page.captureScreenshot') {
                socket.emit('message', JSON.stringify({ id: msg.id, result: { data: 'ZnJhbWU=' } }));
                return;
              }
              if (msg.method === 'Runtime.evaluate') {
                const expr = String(msg.params?.expression ?? '');
                lastEvalExpr = expr;
                if (expr.includes('serializeElement')) {
                  socket.emit('message', JSON.stringify({ id: msg.id, result: { result: { value: sampleElement } } }));
                  return;
                }
                if (expr.includes('data-hd-ref')) {
                  socket.emit(
                    'message',
                    JSON.stringify({
                      id: msg.id,
                      result: {
                        result: {
                          value: {
                            url: 'http://localhost:5005/quality/dashboard',
                            title: '质量总览',
                            viewport: { width: 1280, height: 800 },
                            text: '质量门禁状态 错误',
                            elements: [],
                          },
                        },
                      },
                    }),
                  );
                  return;
                }
                if (expr.includes('$0.className')) {
                  socket.emit(
                    'message',
                    JSON.stringify({ id: msg.id, result: { result: { value: 'quality-overview__body' } } }),
                  );
                  return;
                }
                socket.emit('message', JSON.stringify({ id: msg.id, result: { result: { value: null } } }));
                return;
              }
              socket.emit('message', JSON.stringify({ id: msg.id, result: {} }));
            });
          };
          queueMicrotask(() => socket.emit('open'));
          return socket;
        },
      });
    });
    cleanups.push(() => spy.mockRestore());

    const manager = new EmbeddedBrowserManager({
      storageRoot: tmpRoot,
      onStateChange: () => undefined,
      onFrame: () => undefined,
    });
    const server = new BrowserMcpServer(manager, { version: '0.27.0' });
    cleanups.push(async () => {
      await server.stop();
      await manager.dispose();
    });

    const mcpUrl = await server.ensureStarted();
    await manager.launch({ cdpUrl: 'ws://127.0.0.1:9222/devtools/page/1' });

    const rpc = async (body: Record<string, unknown>) => {
      const res = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${server.token}`,
        },
        body: JSON.stringify(body),
      });
      return (await res.json()) as Record<string, unknown>;
    };

    // 1. 隐式加载 body（DevTools 树初始化）不应被记为用户选中元素
    await manager.selectElement('body', false, true);
    expect(manager.getSelectedElement()).toBeUndefined();

    // 2. 用户点选页面区块后，browser_status / browser_snapshot / browser_selected_element 均返回该区块
    const inspected = await manager.inspectAt(600, 300, true);
    expect(inspected?.stableSelector).toBe('div.quality-overview__body');

    const statusRes = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'browser_status', arguments: {} },
    });
    const statusJson = JSON.parse((statusRes.result as { content: { text: string }[] }).content[0]!.text);
    expect(statusJson.selectedElement).toMatchObject({
      selector: 'div.quality-overview__body',
      text: '质量门禁状态 错误 新代码 1 失败 39 新代码问题',
    });

    const selectedRes = await rpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'browser_selected_element', arguments: {} },
    });
    const selectedJson = JSON.parse((selectedRes.result as { content: { text: string }[] }).content[0]!.text);
    expect(selectedJson).toMatchObject({
      selected: true,
      selector: 'div.quality-overview__body',
      domPath: '#app-adminsubweb > div > div:nth-of-type(3)',
      text: '质量门禁状态 错误 新代码 1 失败 39 新代码问题',
      outerHtml: '<div class="quality-overview__body">质量门禁状态 错误</div>',
    });

    const snapRes = await rpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'browser_snapshot', arguments: {} },
    });
    const snapJson = JSON.parse((snapRes.result as { content: { text: string }[] }).content[0]!.text);
    expect(snapJson.selectedElement?.selector).toBe('div.quality-overview__body');

    // 3. browser_evaluate 支持 $0 自动绑定到当前选中元素
    const evalRes = await rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'browser_evaluate', arguments: { expression: '$0.className' } },
    });
    expect(lastEvalExpr).toContain('__haloSelectedElement');
    expect(JSON.parse((evalRes.result as { content: { text: string }[] }).content[0]!.text)).toBe(
      'quality-overview__body',
    );

    // 4. 清除选中后 browser_selected_element 返回 selected: false
    manager.clearSelectedElement();
    const afterClearRes = await rpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'browser_selected_element', arguments: {} },
    });
    expect(JSON.parse((afterClearRes.result as { content: { text: string }[] }).content[0]!.text).selected).toBe(
      false,
    );

    // 5. 同 URL 页面刷新（Page.frameNavigated）会递增 pageGeneration 并自动清除选中元素
    await manager.inspectAt(600, 300, true);
    expect(manager.getSelectedElement()).toBeDefined();
    const genBefore = manager.getState().pageGeneration ?? 0;
    socket.emit(
      'message',
      JSON.stringify({
        method: 'Page.frameNavigated',
        params: { frame: { url: manager.getState().url || 'http://localhost:5005/quality/dashboard' } },
      }),
    );
    expect(manager.getState().pageGeneration).toBe(genBefore + 1);
    expect(manager.getSelectedElement()).toBeUndefined();
  });

  it('ScreencastPipeline 在 WSL 桥接下支持 2x 无损 PNG 推流，避免 JPEG↔PNG 交替补帧闪烁并对重复推流帧去重', async () => {
    vi.useFakeTimers();
    try {
      const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const fakeClient = {
        connected: true,
        send: async (method: string, params?: Record<string, unknown>) => {
          sent.push({ method, ...(params ? { params } : {}) });
          if (method === 'Page.captureScreenshot') {
            return { data: 'explicit-shot-png-base64' };
          }
          return {};
        },
      } as unknown as CdpClient;

      let dpr = 2;
      let usingWslBridge = true;
      const frames: BrowserFramePayload[] = [];
      const pipeline = new ScreencastPipeline({
        getClient: () => fakeClient,
        isRunning: () => true,
        isDisposed: () => false,
        isUsingWslBridge: () => usingWslBridge,
        getViewport: () => ({ width: 640, height: 480, deviceScaleFactor: dpr }),
        applyViewportMetrics: async () => undefined,
        onFrame: (frame) => frames.push(frame),
      });

      // WSL 桥接下 DPR=2 保留完整 2x 分辨率无损 PNG 推流
      await pipeline.startScreencast(fakeClient);
      expect(sent[0]).toEqual({
        method: 'Page.startScreencast',
        params: { format: 'png', maxWidth: 1280, maxHeight: 960, everyNthFrame: 1 },
      });

      // 非 WSL 桥接下 DPR=3 支持完整 3x 推流
      usingWslBridge = false;
      dpr = 3;
      await pipeline.startScreencast(fakeClient);
      expect(sent[1]).toEqual({
        method: 'Page.startScreencast',
        params: { format: 'png', maxWidth: 1920, maxHeight: 1440, everyNthFrame: 1 },
      });

      // 收到无损 PNG 推流帧后不再自动触发 Page.captureScreenshot 交替重绘
      pipeline.handleScreencastFrame({
        data: 'live-png-base64',
        sessionId: 7,
        metadata: { deviceWidth: 640, deviceHeight: 480 },
      });
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({ format: 'png', data: 'live-png-base64', width: 640, height: 480 });

      await vi.advanceTimersByTimeAsync(500);
      expect(sent.some((c) => c.method === 'Page.captureScreenshot')).toBe(false);

      // 显式按需抓帧后，即使 Chromium 回弹同一份未变化的 screencast 帧也应被去重丢弃，不反复覆盖画面
      await pipeline.captureQuickFrame('png');
      expect(frames).toHaveLength(2);
      expect(frames[1]).toMatchObject({ format: 'png', data: 'explicit-shot-png-base64' });

      pipeline.handleScreencastFrame({
        data: 'live-png-base64',
        sessionId: 8,
        metadata: { deviceWidth: 640, deviceHeight: 480 },
      });
      expect(frames).toHaveLength(2);
      expect(sent).toContainEqual({ method: 'Page.screencastFrameAck', params: { sessionId: 8 } });

      pipeline.reset();
    } finally {
      vi.useRealTimers();
    }
  });

  it('EmbeddedBrowserManager 在 disableScreencast 模式下附着原生 WebContentsView CDP：不推流也不覆盖设备指标，但保留导航与 AI 截图', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'halo-browser-native-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const origConnect = CdpClient.connect.bind(CdpClient);
    const spy = vi.spyOn(CdpClient, 'connect').mockImplementation((wsUrl) => {
      return origConnect(wsUrl, {
        socketFactory: () => {
          const socket = new FakeSocket();
          socket.send = (raw: string) => {
            const msg = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown> };
            calls.push({ method: msg.method, ...(msg.params ? { params: msg.params } : {}) });
            queueMicrotask(() => {
              if (msg.method === 'Page.navigate') {
                socket.emit('message', JSON.stringify({ id: msg.id, result: { frameId: 'f1', loaderId: 'l1' } }));
                socket.emit('message', JSON.stringify({ method: 'Page.loadEventFired', params: {} }));
                return;
              }
              if (msg.method === 'Page.getNavigationHistory') {
                socket.emit(
                  'message',
                  JSON.stringify({
                    id: msg.id,
                    result: { currentIndex: 0, entries: [{ id: 1, url: 'https://example.com', title: 'Example' }] },
                  }),
                );
                return;
              }
              if (msg.method === 'Page.captureScreenshot') {
                socket.emit('message', JSON.stringify({ id: msg.id, result: { data: 'ai-shot-png' } }));
                return;
              }
              socket.emit('message', JSON.stringify({ id: msg.id, result: {} }));
            });
          };
          queueMicrotask(() => socket.emit('open'));
          return socket;
        },
      });
    });
    cleanups.push(() => spy.mockRestore());

    const frames: BrowserFramePayload[] = [];
    const manager = new EmbeddedBrowserManager({
      storageRoot: tmpRoot,
      onStateChange: () => undefined,
      onFrame: (f) => frames.push(f),
    });
    cleanups.push(() => manager.dispose());

    const state = await manager.launch({
      cdpUrl: 'ws://127.0.0.1:54321/cdp/secret',
      url: 'https://example.com',
      disableScreencast: true,
    });
    expect(state.status).toBe('running');
    expect(state.url).toBe('https://example.com');
    expect(state.cdpUrl).toBe('ws://127.0.0.1:54321/cdp/secret');
    // 原生视图模式下绝不启动 screencast，也不篡改原生设备指标，也不产生 UI 截图帧
    expect(calls.some((c) => c.method === 'Page.startScreencast')).toBe(false);
    expect(calls.some((c) => c.method === 'Emulation.setDeviceMetricsOverride')).toBe(false);
    expect(frames).toHaveLength(0);

    // 但 AI MCP 主动请求截图仍正常工作
    const aiShot = await manager.aiScreenshot();
    expect(aiShot).toMatchObject({
      data: 'ai-shot-png',
      mimeType: 'image/png',
      url: 'https://example.com',
      title: 'Example',
    });
  });

  it('terminalBrowserModule 为多个浏览器标签创建独立 EmbeddedBrowserManager 实例并按 tabId 隔离切换与关闭', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'halo-browser-multitab-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const { createTerminalBrowserModule } = await import('../src/host/modules/terminalBrowserModule.ts');
    const posted: Array<{ type: string; tabId?: string; payload: unknown }> = [];
    const globalMap = new Map<string, unknown>();
    const mod = createTerminalBrowserModule({
      platform: {
        storageRoot: tmpRoot,
        extensionVersion: '0.29.2',
        isWorkspaceTrusted: () => true,
        globalState: {
          get: <T>(k: string, fallback?: T) => (globalMap.has(k) ? (globalMap.get(k) as T) : fallback),
          update: async (k: string, v: unknown) => void globalMap.set(k, v),
        },
        settings: {
          get: <T>(_k: string, fallback?: T) => fallback as T,
        },
      } as never,
      post: (msg) => posted.push(msg as { type: string; tabId?: string; payload: unknown }),
      log: () => undefined,
      getWorkspacePath: () => tmpRoot,
      getActiveWorkspacePath: () => tmpRoot,
      readRecentProjects: () => [],
      onBrowserAiToggled: () => undefined,
    });
    cleanups.push(() => mod.dispose());

    const mgr1 = mod.browserManager;
    mod.handleMessage({ type: 'browserSelectTab', payload: { tabId: 'browser-2' } });
    const mgr2 = mod.browserManager;
    expect(mgr2).not.toBe(mgr1);
    expect(posted.at(-1)).toMatchObject({
      type: 'browserState',
      tabId: 'browser-2',
      payload: expect.objectContaining({ status: 'stopped', url: 'about:blank' }),
    });

    // 切回 browser-1 拿到原先独立实例
    mod.handleMessage({ type: 'browserSelectTab', payload: { tabId: 'browser' } });
    expect(mod.browserManager).toBe(mgr1);

    // 关闭 browser-2 后再选择 browser-2 会创建全新实例
    mod.handleMessage({ type: 'browserCloseTab', payload: { tabId: 'browser-2' } });
    mod.handleMessage({ type: 'browserSelectTab', payload: { tabId: 'browser-2' } });
    expect(mod.browserManager).not.toBe(mgr2);
    expect(mod.browserManager).not.toBe(mgr1);
  });

  it('EmbeddedBrowserManager 在主配置目录被占用（code=21）时自动回退到备用槽位并正常启动', async () => {
    if (process.platform === 'win32') return;
    const tmpRoot = await mkdtemp(join(tmpdir(), 'halo-browser-code21-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    // 模拟 CDP HTTP /json/list 端点
    const httpServer = createServer((req, res) => {
      if (req.url === '/json/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/fake' }]));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => httpServer.close(() => resolve())));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    // 模拟浏览器可执行文件：首次使用主配置目录时以 code=21 退出，回退到 slot-2 后输出 DevTools 监听地址并保持存活
    const fakeBrowser = join(tmpRoot, 'fake-chrome');
    const seenProfileArgs: string[] = [];
    const profileLog = join(tmpRoot, 'profiles.log');
    await writeFile(
      fakeBrowser,
      [
        `#!${process.execPath}`,
        `const fs = require('node:fs');`,
        `const arg = process.argv.find((a) => a.startsWith('--user-data-dir=')) || '';`,
        `fs.appendFileSync(${JSON.stringify(profileLog)}, arg + '\\n');`,
        `if (!arg.endsWith('-slot-2')) { process.exit(21); }`,
        `process.stderr.write('DevTools listening on ws://127.0.0.1:${port}/devtools/browser/fake\\n');`,
        `setInterval(() => {}, 1000);`,
      ].join('\n'),
      'utf8',
    );
    await chmod(fakeBrowser, 0o755);

    const origConnect = CdpClient.connect.bind(CdpClient);
    const spy = vi.spyOn(CdpClient, 'connect').mockImplementation((wsUrl) => {
      return origConnect(wsUrl, {
        socketFactory: () => {
          const socket = new FakeSocket();
          socket.send = (raw: string) => {
            const msg = JSON.parse(raw) as { id: number; method: string };
            queueMicrotask(() => {
              if (msg.method === 'Page.getNavigationHistory') {
                socket.emit(
                  'message',
                  JSON.stringify({
                    id: msg.id,
                    result: { currentIndex: 0, entries: [{ id: 1, url: 'about:blank', title: '' }] },
                  }),
                );
                return;
              }
              if (msg.method === 'Page.captureScreenshot') {
                socket.emit('message', JSON.stringify({ id: msg.id, result: { data: 'ok' } }));
                return;
              }
              socket.emit('message', JSON.stringify({ id: msg.id, result: {} }));
            });
          };
          queueMicrotask(() => socket.emit('open'));
          return socket;
        },
      });
    });
    cleanups.push(() => spy.mockRestore());

    const logs: string[] = [];
    const manager = new EmbeddedBrowserManager({
      storageRoot: tmpRoot,
      onStateChange: () => undefined,
      onFrame: () => undefined,
      log: (line) => logs.push(line),
    });
    cleanups.push(() => manager.dispose());

    const state = await manager.launch({ executablePath: fakeBrowser });
    expect(state.status).toBe('running');
    expect(state.error).toBeUndefined();
    expect(logs.some((line) => line.includes('code=21') && line.includes('slot-2'))).toBe(true);

    const { readFile } = await import('node:fs/promises');
    const lines = (await readFile(profileLog, 'utf8')).trim().split('\n');
    seenProfileArgs.push(...lines);
    expect(seenProfileArgs).toEqual([
      `--user-data-dir=${join(tmpRoot, 'browser-profile')}`,
      `--user-data-dir=${join(tmpRoot, 'browser-profile-slot-2')}`,
    ]);

    await manager.stop();
    expect(manager.getState().status).toBe('stopped');
  });

  it('computeLayoutGapRects 准确区分 Flex（横/纵/换行）与 Grid 的 row/column gap 并忽略普通 block', () => {
    expect(
      computeLayoutGapRects({
        display: 'block',
        rowGap: 16,
        columnGap: 16,
        contentBox: { left: 0, top: 0, right: 400, bottom: 200 },
        children: [
          { left: 0, top: 0, right: 400, bottom: 80 },
          { left: 0, top: 96, right: 400, bottom: 180 },
        ],
      }),
    ).toEqual([]);

    const flexWrapGaps = computeLayoutGapRects({
      display: 'flex',
      flexDirection: 'row',
      rowGap: 12,
      columnGap: 16,
      contentBox: { left: 20, top: 20, right: 320, bottom: 200 },
      children: [
        { left: 20, top: 20, right: 120, bottom: 70 },
        { left: 136, top: 20, right: 236, bottom: 70 },
        { left: 20, top: 82, right: 120, bottom: 132 },
      ],
    });
    expect(flexWrapGaps).toEqual([
      { x: 120, y: 20, width: 16, height: 50, axis: 'column' },
      { x: 20, y: 70, width: 216, height: 12, axis: 'row' },
    ]);

    const flexColGaps = computeLayoutGapRects({
      display: 'inline-flex',
      flexDirection: 'column',
      rowGap: 10,
      columnGap: 0,
      contentBox: { left: 10, top: 10, right: 210, bottom: 210 },
      children: [
        { left: 10, top: 10, right: 210, bottom: 50 },
        { left: 10, top: 60, right: 210, bottom: 100 },
      ],
    });
    expect(flexColGaps).toEqual([{ x: 10, y: 50, width: 200, height: 10, axis: 'row' }]);

    const gridGaps = computeLayoutGapRects({
      display: 'grid',
      rowGap: 8,
      columnGap: 20,
      gridTemplateColumns: '100px 200px',
      gridTemplateRows: '40px 60px',
      contentBox: { left: 50, top: 30, right: 370, bottom: 138 },
      children: [],
    });
    expect(gridGaps).toEqual([
      { x: 150, y: 30, width: 20, height: 108, axis: 'column' },
      { x: 50, y: 70, width: 320, height: 8, axis: 'row' },
    ]);
  });

  it('buildChromiumLaunchArgs 在 Windows 与 WSL Windows 模式下启用 --disable-gpu 与后台防节流参数', () => {
    const winArgs = buildChromiumLaunchArgs({
      viewportWidth: 1024,
      viewportHeight: 720,
      deviceScaleFactor: 2,
      userDataDir: 'C:\\Users\\demo\\AppData\\Local\\Halo\\browser-profile',
      platform: 'win32',
    });
    expect(winArgs).toContain('--disable-gpu');
    expect(winArgs).toContain('--disable-background-timer-throttling');
    expect(winArgs).toContain('--disable-backgrounding-occluded-windows');
    expect(winArgs).toContain('--disable-renderer-backgrounding');
    expect(winArgs).toContain('--user-data-dir=C:\\Users\\demo\\AppData\\Local\\Halo\\browser-profile');
    expect(winArgs[winArgs.length - 1]).toBe('about:blank');

    const wslWinArgs = buildChromiumLaunchArgs({
      viewportWidth: 1024,
      viewportHeight: 720,
      deviceScaleFactor: 2,
      platform: 'linux',
      isWslWinExe: true,
    });
    expect(wslWinArgs).toContain('--disable-gpu');

    const linuxArgs = buildChromiumLaunchArgs({
      viewportWidth: 1024,
      viewportHeight: 720,
      deviceScaleFactor: 2,
      platform: 'linux',
      isWslWinExe: false,
    });
    expect(linuxArgs).not.toContain('--disable-gpu');
    expect(linuxArgs).toContain('--disable-backgrounding-occluded-windows');
  });

  it('selectDebuggablePageTarget 跳过内部 edge/chrome/devtools 页面优先选择可调试空白页或网页', () => {
    expect(
      selectDebuggablePageTarget([
        { type: 'page', url: 'edge://sidebar', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/internal' },
        { type: 'page', url: 'chrome-untrusted://edge-hub/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/hub' },
        { type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/blank' },
      ]),
    ).toEqual({ preferred: 'ws://127.0.0.1:9222/devtools/page/blank' });

    expect(
      selectDebuggablePageTarget([
        { type: 'page', url: 'devtools://devtools/bundled/inspector.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/dt' },
        { type: 'page', url: 'https://example.com', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/web' },
      ]),
    ).toEqual({ preferred: 'ws://127.0.0.1:9222/devtools/page/web' });

    expect(
      selectDebuggablePageTarget([
        { type: 'page', url: 'edge://newtab/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/edge' },
      ]),
    ).toEqual({ fallback: 'ws://127.0.0.1:9222/devtools/page/edge' });

    expect(selectDebuggablePageTarget([{ type: 'service_worker', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/sw' }])).toEqual({});
  });
});
