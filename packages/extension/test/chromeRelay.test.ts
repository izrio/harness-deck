import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  ChromeRelayBridge,
  type ChromeRelayAction,
  type ChromeRelayConfigFile,
  type ChromeRelayStatus,
} from '../src/browser/ChromeRelayBridge.ts';
import { BrowserMcpServer } from '../src/browser/BrowserMcpServer.ts';
import type { EmbeddedBrowserManager } from '../src/browser/EmbeddedBrowserManager.ts';

const EXTENSION_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const tempDirs: string[] = [];
const bridges: ChromeRelayBridge[] = [];
const sockets: WebSocket[] = [];

async function makeTempConfigPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'halo-chrome-relay-'));
  tempDirs.push(dir);
  return join(dir, 'chrome-relay.json');
}

function createBridge(options?: ConstructorParameters<typeof ChromeRelayBridge>[0]): ChromeRelayBridge {
  const bridge = new ChromeRelayBridge(options);
  bridges.push(bridge);
  return bridge;
}

function openClient(
  url: string,
  options?: {
    headers?: Record<string, string>;
    origin?: string;
  },
): Promise<{ ws: WebSocket }> {
  return new Promise((resolvePromise, reject) => {
    const ws = new WebSocket(url, {
      ...(options?.headers ? { headers: options.headers } : {}),
      ...(options?.origin !== undefined ? { origin: options.origin } : {}),
    });
    sockets.push(ws);
    ws.once('open', () => resolvePromise({ ws }));
    ws.once('error', (err) => reject(err));
  });
}

function expectRejectedUpgrade(
  url: string,
  expectedStatus: number,
  options?: { headers?: Record<string, string>; origin?: string },
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const ws = new WebSocket(url, {
      ...(options?.headers ? { headers: options.headers } : {}),
      ...(options?.origin !== undefined ? { origin: options.origin } : {}),
    });
    sockets.push(ws);
    let settled = false;
    ws.once('unexpected-response', (_req, res) => {
      settled = true;
      res.resume();
      try {
        expect(res.statusCode).toBe(expectedStatus);
        resolvePromise();
      } catch (err) {
        reject(err);
      } finally {
        ws.terminate();
      }
    });
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      ws.close();
      reject(new Error(`Expected upgrade rejection with ${expectedStatus}, but connection opened`));
    });
    ws.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function waitForStatus(
  bridge: ChromeRelayBridge,
  predicate: (status: ChromeRelayStatus) => boolean,
): Promise<ChromeRelayStatus> {
  const current = bridge.getStatus();
  if (predicate(current)) return Promise.resolve(current);
  return new Promise((resolvePromise) => {
    const off = bridge.onStatusChange((status) => {
      if (predicate(status)) {
        off();
        resolvePromise(status);
      }
    });
  });
}

afterEach(async () => {
  while (sockets.length > 0) {
    const ws = sockets.pop();
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      ws.terminate();
    }
  }
  while (bridges.length > 0) {
    const bridge = bridges.pop();
    await bridge?.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('ChromeRelayBridge', () => {
  it('binds exclusively to 127.0.0.1 and writes a 0600 config file', async () => {
    const configPath = await makeTempConfigPath();
    const bridge = createBridge({ configPath });

    const status = await bridge.start();
    expect(status.running).toBe(true);
    expect(status.connected).toBe(false);
    expect(status.host).toBe('127.0.0.1');
    expect(status.port).toBeTypeOf('number');
    expect(status.port!).toBeGreaterThan(0);
    expect(status.wsUrl).toBe(`ws://127.0.0.1:${status.port}/relay`);
    expect(status.token.length).toBeGreaterThanOrEqual(64);
    expect(status.configPath).toBe(configPath);

    const raw = await readFile(configPath, 'utf8');
    const config = JSON.parse(raw) as ChromeRelayConfigFile;
    expect(config.version).toBe(1);
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(status.port);
    expect(config.token).toBe(status.token);
    expect(config.wsUrl).toBe(status.wsUrl);

    if (process.platform !== 'win32') {
      const fileStat = await stat(configPath);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }
  });

  it('rejects connections with missing/wrong token or disallowed web origins', async () => {
    const configPath = await makeTempConfigPath();
    const bridge = createBridge({ configPath });
    const status = await bridge.start();
    const wsUrl = status.wsUrl!;

    await expectRejectedUpgrade(wsUrl, 401, { origin: EXTENSION_ORIGIN });
    await expectRejectedUpgrade(`${wsUrl}?token=wrong-token`, 401, { origin: EXTENSION_ORIGIN });
    await expectRejectedUpgrade(wsUrl, 401, {
      origin: EXTENSION_ORIGIN,
      headers: { Authorization: 'Bearer invalid-token' },
    });

    await expectRejectedUpgrade(`${wsUrl}?token=${encodeURIComponent(status.token)}`, 403, {
      origin: 'https://evil.example.com',
    });
    await expectRejectedUpgrade(`${wsUrl}?token=${encodeURIComponent(status.token)}`, 403, {
      origin: 'http://localhost:3000',
    });
    await expectRejectedUpgrade(`${wsUrl}?token=${encodeURIComponent(status.token)}`, 403, {
      origin: 'null',
    });
  });

  it('accepts valid chrome-extension handshake and tracks hello metadata', async () => {
    const configPath = await makeTempConfigPath();
    const bridge = createBridge({ configPath });
    const status = await bridge.start();

    const { ws } = await openClient(`${status.wsUrl}?token=${encodeURIComponent(status.token)}`, {
      origin: EXTENSION_ORIGIN,
    });

    const welcomePromise = new Promise<Record<string, unknown>>((resolvePromise) => {
      ws.once('message', (data) => {
        resolvePromise(JSON.parse(String(data)) as Record<string, unknown>);
      });
    });

    ws.send(
      JSON.stringify({
        type: 'hello',
        extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        extensionVersion: '0.1.0',
        groups: [{ scopeId: 'session-1', groupId: 11, title: 'Halo', tabCount: 1 }],
      }),
    );

    const welcome = await welcomePromise;
    expect(welcome.type).toBe('welcome');

    const connected = await waitForStatus(bridge, (s) => s.connected && s.groupCount === 1);
    expect(connected.extensionId).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(connected.extensionVersion).toBe('0.1.0');
    expect(connected.groups[0]).toMatchObject({ scopeId: 'session-1', groupId: 11, title: 'Halo', tabCount: 1 });
  });

  it('dispatches open/snapshot/click/type/screenshot/listTabs/closeGroup by scopeId and returns responses', async () => {
    const configPath = await makeTempConfigPath();
    const bridge = createBridge({ configPath });
    const status = await bridge.start();

    const { ws } = await openClient(`${status.wsUrl}?token=${encodeURIComponent(status.token)}`, {
      origin: EXTENSION_ORIGIN,
    });

    const received: Array<{ id: string; scopeId: string; action: ChromeRelayAction; params: Record<string, unknown> }> = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as {
        type: string;
        id: string;
        scopeId: string;
        action: ChromeRelayAction;
        params: Record<string, unknown>;
      };
      if (msg.type !== 'request') return;
      received.push(msg);

      let result: unknown = { ok: true };
      switch (msg.action) {
        case 'open':
          result = {
            scopeId: msg.scopeId,
            groupId: 7,
            groupTitle: 'Halo',
            tabId: 101,
            tabCount: 1,
            url: msg.params.url,
            title: 'Example',
          };
          break;
        case 'snapshot':
          result = {
            scopeId: msg.scopeId,
            groupId: 7,
            tabId: 101,
            url: 'https://example.com',
            title: 'Example',
            elements: [{ ref: 'e1', tag: 'button', name: 'Sign in', x: 100, y: 50, width: 80, height: 32 }],
          };
          break;
        case 'click':
          result = { ok: true, scopeId: msg.scopeId, groupId: 7, tabId: 101, x: 100, y: 50 };
          break;
        case 'type':
          result = { ok: true, scopeId: msg.scopeId, groupId: 7, tabId: 101, typedLength: String(msg.params.text).length };
          break;
        case 'screenshot':
          result = { scopeId: msg.scopeId, groupId: 7, tabId: 101, mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' };
          break;
        case 'listTabs':
          result = {
            scopeId: msg.scopeId,
            groupId: 7,
            tabs: [{ tabId: 101, url: 'https://example.com', title: 'Example', active: false }],
            groups: [{ scopeId: msg.scopeId, groupId: 7, title: 'Halo', tabCount: 1 }],
          };
          break;
        case 'closeGroup':
          result = { ok: true, scopeId: msg.scopeId, closedTabs: 1 };
          break;
      }

      ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result }));
    });

    await waitForStatus(bridge, (s) => s.connected);

    const openRes = await bridge.sendCommand<{ groupId: number; tabId: number }>('scope-alpha', 'open', {
      url: 'https://example.com',
    });
    expect(openRes.groupId).toBe(7);
    expect(openRes.tabId).toBe(101);
    expect(bridge.getStatus().groupCount).toBe(1);

    const snapRes = await bridge.sendCommand<{ elements: Array<{ ref: string }> }>('scope-alpha', 'snapshot');
    expect(snapRes.elements[0]?.ref).toBe('e1');

    const clickRes = await bridge.sendCommand<{ ok: boolean }>('scope-alpha', 'click', { ref: 'e1' });
    expect(clickRes.ok).toBe(true);

    const typeRes = await bridge.sendCommand<{ typedLength: number }>('scope-alpha', 'type', {
      ref: 'e2',
      text: 'hello halo',
      clear: true,
    });
    expect(typeRes.typedLength).toBe(10);

    const shotRes = await bridge.sendCommand<{ mimeType: string; dataBase64: string }>('scope-alpha', 'screenshot');
    expect(shotRes.mimeType).toBe('image/png');
    expect(shotRes.dataBase64).toBe('iVBORw0KGgo=');

    const tabsRes = await bridge.sendCommand<{ tabs: Array<{ tabId: number }> }>('scope-alpha', 'listTabs');
    expect(tabsRes.tabs).toHaveLength(1);

    const closeRes = await bridge.sendCommand<{ ok: boolean; closedTabs: number }>('scope-alpha', 'closeGroup');
    expect(closeRes).toEqual({ ok: true, scopeId: 'scope-alpha', closedTabs: 1 });
    expect(bridge.getStatus().groupCount).toBe(0);
    expect(bridge.getStatus().pendingCount).toBe(0);

    expect(received.map((r) => r.action)).toEqual([
      'open',
      'snapshot',
      'click',
      'type',
      'screenshot',
      'listTabs',
      'closeGroup',
    ]);
    expect(received.every((r) => r.scopeId === 'scope-alpha')).toBe(true);
  });

  it('cleans up timed-out requests and handles disconnect cleanly', async () => {
    const configPath = await makeTempConfigPath();
    const bridge = createBridge({ configPath, defaultTimeoutMs: 500 });
    const status = await bridge.start();

    const { ws } = await openClient(`${status.wsUrl}?token=${encodeURIComponent(status.token)}`, {
      origin: EXTENSION_ORIGIN,
    });
    await waitForStatus(bridge, (s) => s.connected);

    // Timeout case: client never responds
    await expect(bridge.sendCommand('scope-timeout', 'snapshot', {}, 40)).rejects.toThrow(/timed out/i);
    expect(bridge.getStatus().pendingCount).toBe(0);

    // Disconnect case: in-flight command rejects when socket closes
    const inFlight = bridge.sendCommand('scope-drop', 'open', { url: 'https://example.com' }, 5_000);
    ws.close(1000, 'closing');
    await expect(inFlight).rejects.toThrow(/disconnected/i);

    const afterDrop = await waitForStatus(bridge, (s) => !s.connected);
    expect(afterDrop.pendingCount).toBe(0);
    expect(afterDrop.groupCount).toBe(0);
  });

  it('disconnects old clients and rotates config file when regenerating token', async () => {
    const configPath = await makeTempConfigPath();
    const bridge = createBridge({ configPath });
    const status = await bridge.start();
    const oldToken = status.token;

    const { ws } = await openClient(`${status.wsUrl}?token=${encodeURIComponent(oldToken)}`, {
      origin: EXTENSION_ORIGIN,
    });
    await waitForStatus(bridge, (s) => s.connected);

    const closeCodePromise = new Promise<number>((resolvePromise) => {
      ws.once('close', (code) => resolvePromise(code));
    });

    const newToken = await bridge.regenerateToken();
    expect(newToken).not.toBe(oldToken);
    expect(newToken.length).toBeGreaterThanOrEqual(64);

    const closeCode = await closeCodePromise;
    expect(closeCode).toBe(4001);

    const updatedConfig = JSON.parse(await readFile(configPath, 'utf8')) as ChromeRelayConfigFile;
    expect(updatedConfig.token).toBe(newToken);
    if (process.platform !== 'win32') {
      const fileStat = await stat(configPath);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    await expectRejectedUpgrade(`${status.wsUrl}?token=${encodeURIComponent(oldToken)}`, 401, {
      origin: EXTENSION_ORIGIN,
    });

    const { ws: newWs } = await openClient(status.wsUrl!, {
      origin: EXTENSION_ORIGIN,
      headers: { Authorization: `Bearer ${newToken}` },
    });
    expect(newWs.readyState).toBe(WebSocket.OPEN);
    await waitForStatus(bridge, (s) => s.connected);
  });

  it('ignores malformed JSON frames and enforces payload size limit', async () => {
    const configPath = await makeTempConfigPath();
    const bridge = createBridge({ configPath, maxPayloadBytes: 256 });
    const status = await bridge.start();

    const { ws } = await openClient(`${status.wsUrl}?token=${encodeURIComponent(status.token)}`, {
      origin: EXTENSION_ORIGIN,
    });
    await waitForStatus(bridge, (s) => s.connected);

    ws.send('{not valid json');
    ws.send(JSON.stringify({ type: 'ping' }));
    const pong = await new Promise<Record<string, unknown>>((resolvePromise) => {
      ws.once('message', (data) => resolvePromise(JSON.parse(String(data)) as Record<string, unknown>));
    });
    expect(pong.type).toBe('pong');

    const closePromise = new Promise<number>((resolvePromise) => {
      ws.once('close', (code) => resolvePromise(code));
    });
    ws.send('x'.repeat(1024));
    expect(await closePromise).toBe(1009);
  });

  it('ships a valid Manifest V3 chrome extension with minimal permissions', async () => {
    const extDir = resolve(process.cwd(), 'packages/chrome-extension');
    const manifestPath = join(extDir, 'manifest.json');
    expect(existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      manifest_version: number;
      permissions: string[];
      host_permissions?: string[];
      background: { service_worker: string };
      action: { default_popup: string };
    };

    expect(manifest.manifest_version).toBe(3);
    expect([...manifest.permissions].sort()).toEqual([
      'activeTab',
      'alarms',
      'debugger',
      'storage',
      'tabGroups',
      'tabs',
    ]);
    expect(manifest.host_permissions).toBeUndefined();
    expect(existsSync(join(extDir, manifest.background.service_worker))).toBe(true);
    expect(existsSync(join(extDir, manifest.action.default_popup))).toBe(true);
    expect(existsSync(join(extDir, 'popup.js'))).toBe(true);
    expect(existsSync(join(extDir, 'README.md'))).toBe(true);
  });

  it('integrates ChromeRelayBridge into BrowserMcpServer with browser_status and target="chrome" end-to-end', async () => {
    const configPath = await makeTempConfigPath();
    const bridge = createBridge({ configPath });
    const status = await bridge.start();

    const fakeBrowser = {
      isAiEnabled: () => true,
      setMcpUrl: () => undefined,
      getSelectedElementSummary: () => undefined,
      getState: () => ({
        tabId: 'browser',
        status: 'stopped' as const,
        url: 'about:blank',
        title: '',
        viewportWidth: 1280,
        viewportHeight: 800,
        viewportPreset: 'desktop' as const,
        consoleLogs: [],
        cdpUrl: undefined,
      }),
    } as unknown as EmbeddedBrowserManager;

    const mcpServer = new BrowserMcpServer(fakeBrowser, {
      version: '1.0.0',
      chromeRelay: bridge,
    });
    const mcpUrl = await mcpServer.ensureStarted();

    const rpc = async (body: Record<string, unknown>, scope?: string) => {
      const res = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mcpServer.token}`,
          ...(scope ? { 'X-Halo-Browser-Session': scope } : {}),
        },
        body: JSON.stringify(body),
      });
      return (await res.json()) as {
        result?: {
          isError?: boolean;
          tools?: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>;
          content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
        };
      };
    };

    try {
      // 1. tools/list exposes target parameter on the 7 supported tools
      const listRes = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const tools = listRes.result?.tools ?? [];
      for (const toolName of [
        'browser_navigate',
        'browser_snapshot',
        'browser_click',
        'browser_type',
        'browser_screenshot',
        'browser_list_tabs',
        'browser_close_tab',
      ]) {
        const def = tools.find((t) => t.name === toolName);
        expect(def?.inputSchema.properties?.target).toBeDefined();
      }

      // 2. browser_status reports disconnected chromeRelay before extension connects
      const statusBefore = await rpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'browser_status', arguments: {} },
      });
      const parsedBefore = JSON.parse(statusBefore.result!.content![0]!.text!) as {
        chromeRelay: { running: boolean; connected: boolean; port?: number; groupCount: number };
      };
      expect(parsedBefore.chromeRelay).toMatchObject({
        running: true,
        connected: false,
        port: status.port,
        groupCount: 0,
      });

      // 3. target='chrome' while disconnected returns actionable error guidance
      const disconnectedNav = await rpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'browser_navigate', arguments: { url: 'https://example.com', target: 'chrome' } },
      });
      expect(disconnectedNav.result?.isError).toBe(true);
      expect(disconnectedNav.result?.content?.[0]?.text).toMatch(/Chrome relay extension is not connected/i);

      // 4. Connect simulated Chrome extension and drive full MCP round-trip
      const { ws } = await openClient(`${status.wsUrl}?token=${encodeURIComponent(status.token)}`, {
        origin: EXTENSION_ORIGIN,
      });
      const received: Array<{ scopeId: string; action: ChromeRelayAction; params: Record<string, unknown> }> = [];
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as {
          type: string;
          id: string;
          scopeId: string;
          action: ChromeRelayAction;
          params: Record<string, unknown>;
        };
        if (msg.type !== 'request') return;
        received.push({ scopeId: msg.scopeId, action: msg.action, params: msg.params });
        let result: unknown = { ok: true };
        switch (msg.action) {
          case 'open':
            result = { scopeId: msg.scopeId, groupId: 21, groupTitle: 'Halo', tabId: 301, tabCount: 1, url: msg.params.url };
            break;
          case 'snapshot':
            result = { scopeId: msg.scopeId, groupId: 21, url: 'https://example.com', elements: [{ ref: 'e1', tag: 'button' }] };
            break;
          case 'click':
            result = { ok: true, ref: msg.params.ref };
            break;
          case 'type':
            result = { ok: true, ref: msg.params.ref, text: msg.params.text, submit: msg.params.submit };
            break;
          case 'screenshot':
            result = { scopeId: msg.scopeId, groupId: 21, mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' };
            break;
          case 'listTabs':
            result = { tabs: [{ tabId: 301, url: 'https://example.com' }], groups: [{ scopeId: msg.scopeId, groupId: 21, tabCount: 1 }] };
            break;
          case 'closeGroup':
            result = { ok: true, closedTabs: 1 };
            break;
        }
        ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result }));
      });
      await waitForStatus(bridge, (s) => s.connected);

      const navRes = await rpc(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'browser_navigate', arguments: { url: 'https://example.com', target: 'chrome' } },
        },
        'session-chrome-1',
      );
      expect(navRes.result?.isError).toBeFalsy();
      expect(JSON.parse(navRes.result!.content![0]!.text!)).toMatchObject({ groupId: 21, url: 'https://example.com' });

      const snapRes = await rpc(
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'browser_snapshot', arguments: { target: 'chrome' } },
        },
        'session-chrome-1',
      );
      expect(JSON.parse(snapRes.result!.content![0]!.text!)).toMatchObject({ elements: [{ ref: 'e1' }] });

      const clickRes = await rpc(
        {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'browser_click', arguments: { ref: 'e1', target: 'chrome' } },
        },
        'session-chrome-1',
      );
      expect(JSON.parse(clickRes.result!.content![0]!.text!)).toMatchObject({ ok: true, ref: 'e1' });

      const typeRes = await rpc(
        {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'browser_type', arguments: { ref: 'e2', text: 'halo', submit: true, target: 'chrome' } },
        },
        'session-chrome-1',
      );
      expect(JSON.parse(typeRes.result!.content![0]!.text!)).toMatchObject({ ok: true, text: 'halo', submit: true });

      const shotRes = await rpc(
        {
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: { name: 'browser_screenshot', arguments: { target: 'chrome' } },
        },
        'session-chrome-1',
      );
      expect(shotRes.result?.content?.[0]).toEqual({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' });

      const tabsRes = await rpc(
        {
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'browser_list_tabs', arguments: { target: 'chrome' } },
        },
        'session-chrome-1',
      );
      expect(JSON.parse(tabsRes.result!.content![0]!.text!)).toMatchObject({ tabs: [{ tabId: 301 }] });

      const statusAfter = await rpc({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'browser_status', arguments: {} },
      });
      expect(JSON.parse(statusAfter.result!.content![0]!.text!).chromeRelay).toMatchObject({
        running: true,
        connected: true,
        groupCount: 1,
      });

      const closeRes = await rpc(
        {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'browser_close_tab', arguments: { target: 'chrome' } },
        },
        'session-chrome-1',
      );
      expect(JSON.parse(closeRes.result!.content![0]!.text!)).toEqual({ ok: true, closedTabs: 1 });

      const snapMaxRes = await rpc(
        {
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: { name: 'browser_snapshot', arguments: { maxElements: 120, target: 'chrome' } },
        },
        'session-chrome-1',
      );
      expect(snapMaxRes.result?.isError).toBeFalsy();

      const clickFullRes = await rpc(
        {
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/call',
          params: {
            name: 'browser_click',
            arguments: {
              selector: '#submit',
              x: 42,
              y: 84,
              button: 'right',
              doubleClick: true,
              target: 'chrome',
            },
          },
        },
        'session-chrome-1',
      );
      expect(clickFullRes.result?.isError).toBeFalsy();

      const typeFullRes = await rpc(
        {
          jsonrpc: '2.0',
          id: 14,
          method: 'tools/call',
          params: {
            name: 'browser_type',
            arguments: {
              selector: 'input[name="q"]',
              text: 'query',
              clear: true,
              submit: true,
              target: 'chrome',
            },
          },
        },
        'session-chrome-1',
      );
      expect(typeFullRes.result?.isError).toBeFalsy();

      expect(received).toEqual([
        { scopeId: 'session-chrome-1', action: 'open', params: { url: 'https://example.com' } },
        { scopeId: 'session-chrome-1', action: 'snapshot', params: { interactive: true } },
        { scopeId: 'session-chrome-1', action: 'click', params: { ref: 'e1' } },
        { scopeId: 'session-chrome-1', action: 'type', params: { ref: 'e2', text: 'halo', submit: true } },
        { scopeId: 'session-chrome-1', action: 'screenshot', params: {} },
        { scopeId: 'session-chrome-1', action: 'listTabs', params: {} },
        { scopeId: 'session-chrome-1', action: 'closeGroup', params: {} },
        { scopeId: 'session-chrome-1', action: 'snapshot', params: { interactive: true, maxElements: 120 } },
        {
          scopeId: 'session-chrome-1',
          action: 'click',
          params: { selector: '#submit', x: 42, y: 84, button: 'right', doubleClick: true },
        },
        {
          scopeId: 'session-chrome-1',
          action: 'type',
          params: { selector: 'input[name="q"]', text: 'query', clear: true, submit: true },
        },
      ]);
    } finally {
      await mcpServer.stop();
    }
  });
});
