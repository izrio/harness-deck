/**
 * 内置浏览器 MCP Server（BrowserMcpServer）与 Stdio 桥接脚本生成器：
 * - 在宿主进程内监听 `127.0.0.1:0`（随机端口 + 一次性 Bearer Token），对外提供标准 MCP JSON-RPC 2.0 Streamable HTTP 端点 `/mcp`；
 * - 同时在 `storageRoot/runtime/browser-mcp-bridge.cjs` 生成零依赖 Node stdio 桥接脚本，
 *   让所有支持 stdio MCP 的 AI 代理（DeepSeek dsh / Claude / Codex / CodeBuddy / ZCode / 全部 ACP 代理）开箱即用直连右侧内置浏览器。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import type { BrowserStatus, McpServerConfig } from '@harness-deck/shared';
import type { ChromeRelayAction, ChromeRelayBridge } from './ChromeRelayBridge.ts';
import type { EmbeddedBrowserManager } from './EmbeddedBrowserManager.ts';

export const BUILTIN_BROWSER_MCP_ID = '__halo_browser__';
export const BUILTIN_BROWSER_MCP_NAME = 'halo-browser';
export const BUILTIN_BROWSER_MCP_INSTRUCTIONS =
  'Controls the Halo built-in live browser visible in the IDE sidebar. ' +
  'Each chat session is automatically bound to its own isolated browser instance so multiple concurrent sessions can verify different features without interfering with each other. ' +
  'Whenever the user asks to view, inspect, test, screenshot, click, debug, or verify a web page or local dev server (such as localhost / 127.0.0.1), ' +
  'prefer these halo-browser tools (browser_status, browser_selected_element, browser_navigate, browser_snapshot, browser_screenshot, browser_console, browser_evaluate, browser_click, browser_type, browser_new_tab, browser_list_tabs, browser_close_tab) ' +
  'over curl, headless browser scripts, or other browser tooling. ' +
  'Omit tabId to automatically operate on this session\'s dedicated browser; use browser_new_tab and pass tabId if you need extra isolated tabs within the same session. ' +
  'When the user refers to a selected/highlighted section or element in the browser, call browser_selected_element (or read selectedElement from browser_status/browser_snapshot, or reference $0 in browser_evaluate).';

/** 为某个会话构造稳定且 URL/目录安全的浏览器隔离作用域 ID（避免超长会话 ID 前缀碰撞）。 */
export function buildBrowserSessionScope(backendId: string, sessionId?: string): string {
  const safeBackend = backendId.trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, '-') || 'agent';
  const rawSession = sessionId?.trim();
  if (!rawSession) return `session-${safeBackend}`;
  const cleanSession = rawSession.replace(/[^a-zA-Z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '');
  if (cleanSession.length > 0 && cleanSession.length <= 36) {
    return `session-${safeBackend}-${cleanSession}`;
  }
  const digest = createHash('sha256').update(`${safeBackend}:${rawSession}`).digest('hex').slice(0, 12);
  const prefix = cleanSession.slice(0, 20) || 's';
  return `session-${safeBackend}-${prefix}-${digest}`;
}

export interface BrowserTabSummary {
  readonly tabId: string;
  readonly ownerSession?: string;
  readonly active: boolean;
  readonly status: BrowserStatus;
  readonly url: string;
  readonly title: string;
}

export interface BrowserMcpTargetResolver {
  readonly resolveBrowser: (scopeId?: string) => {
    readonly tabId: string;
    readonly browser: EmbeddedBrowserManager;
  };
  readonly createIsolatedBrowser?: (options?: { readonly label?: string; readonly ownerSession?: string }) => {
    readonly tabId: string;
    readonly browser: EmbeddedBrowserManager;
  };
  readonly listBrowsers?: () => readonly BrowserTabSummary[];
  readonly closeBrowser?: (tabId: string) => Promise<boolean>;
  readonly onServerUrlChange?: (baseUrl: string | undefined) => void;
}

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

const TAB_ID_PROP = {
  tabId: {
    type: 'string',
    description:
      'Optional isolated browser tab ID. Omit to automatically target this session\'s dedicated browser instance.',
  },
} as const;

const TARGET_PROP = {
  target: {
    type: 'string',
    enum: ['embedded', 'chrome'],
    description:
      "'embedded' (default) or 'chrome' to drive the user's logged-in Chrome browser in an isolated Halo Tab Group.",
  },
} as const;

export interface BrowserMcpServerOptions {
  readonly version?: string;
  readonly chromeRelay?: ChromeRelayBridge;
  readonly log?: (line: string) => void;
}

const BROWSER_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'browser_status',
    description:
      'Get the current state of the Halo built-in browser (tabId, status, URL, title, viewport, console error count, and currently user-selected element summary if any).',
    inputSchema: { type: 'object', properties: { ...TAB_ID_PROP } },
  },
  {
    name: 'browser_list_tabs',
    description:
      'List all active Halo built-in browser tabs/instances (including per-session isolated browsers) with their tabId, status, URL, and title.',
    inputSchema: { type: 'object', properties: { ...TARGET_PROP } },
  },
  {
    name: 'browser_new_tab',
    description:
      'Create a new isolated browser instance/tab (with its own Chromium process and profile) and optionally navigate to a URL. Returns the new tabId to pass to other browser_* tools.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Optional URL to navigate to immediately after creating the tab.' },
        label: { type: 'string', description: 'Optional short label for this browser tab (e.g. "checkout-test").' },
      },
    },
  },
  {
    name: 'browser_close_tab',
    description:
      'Stop and close an isolated browser tab/instance to release its Chromium process (defaults to this session\'s browser tab when tabId is omitted).',
    inputSchema: { type: 'object', properties: { ...TAB_ID_PROP, ...TARGET_PROP } },
  },
  {
    name: 'browser_selected_element',
    description:
      'Get detailed information about the DOM element or section currently selected/highlighted by the user in the Halo built-in browser (stable CSS selector, visible text, outerHTML, attributes, bounding rect, and matched CSS rules).',
    inputSchema: { type: 'object', properties: { ...TAB_ID_PROP } },
  },
  {
    name: 'browser_navigate',
    description: 'Navigate the built-in browser to a URL (automatically launches the browser if stopped).',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'URL to open (e.g. http://localhost:5173 or https://example.com).' },
        ...TAB_ID_PROP,
        ...TARGET_PROP,
      },
    },
  },
  {
    name: 'browser_snapshot',
    description:
      'Inspect the current page in the built-in browser. Returns visible text and numbered interactive elements (ref e1, e2, ...) with their coordinates for clicking/typing.',
    inputSchema: {
      type: 'object',
      properties: {
        maxElements: { type: 'number', description: 'Maximum interactive elements to return (default 60, max 150).' },
        ...TAB_ID_PROP,
        ...TARGET_PROP,
      },
    },
  },
  {
    name: 'browser_click',
    description: 'Click an element in the built-in browser by snapshot ref (e.g. "e3"), CSS selector, or viewport (x, y) coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from browser_snapshot (e.g. "e3").' },
        selector: { type: 'string', description: 'CSS selector to click.' },
        x: { type: 'number', description: 'Viewport X coordinate in pixels.' },
        y: { type: 'number', description: 'Viewport Y coordinate in pixels.' },
        button: { type: 'string', enum: ['left', 'middle', 'right'], description: 'Mouse button (default left).' },
        doubleClick: { type: 'boolean', description: 'Double-click when true.' },
        ...TAB_ID_PROP,
        ...TARGET_PROP,
      },
    },
  },
  {
    name: 'browser_type',
    description: 'Type text into an input/editable element in the built-in browser (by ref or CSS selector, or currently focused element).',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        ref: { type: 'string', description: 'Element ref from browser_snapshot (e.g. "e2").' },
        selector: { type: 'string', description: 'CSS selector of input element.' },
        text: { type: 'string', description: 'Text to type.' },
        clear: { type: 'boolean', description: 'Clear existing value before typing.' },
        submit: { type: 'boolean', description: 'Press Enter after typing.' },
        ...TAB_ID_PROP,
        ...TARGET_PROP,
      },
    },
  },
  {
    name: 'browser_press_key',
    description: 'Press a keyboard key in the built-in browser (e.g. Enter, Escape, Tab, Backspace, ArrowDown).',
    inputSchema: {
      type: 'object',
      required: ['key'],
      properties: {
        key: { type: 'string', description: 'Key name (e.g. Enter, Escape, Tab, ArrowDown).' },
        modifiers: { type: 'number', description: 'Optional CDP modifier bitmask (1=Alt, 2=Ctrl, 4=Meta, 8=Shift).' },
        ...TAB_ID_PROP,
      },
    },
  },
  {
    name: 'browser_scroll',
    description: 'Scroll the page or a specific element in the built-in browser.',
    inputSchema: {
      type: 'object',
      properties: {
        deltaY: { type: 'number', description: 'Vertical scroll delta in pixels (positive scrolls down, default 480).' },
        deltaX: { type: 'number', description: 'Horizontal scroll delta in pixels (default 0).' },
        selector: { type: 'string', description: 'Optional CSS selector to scroll over.' },
        ...TAB_ID_PROP,
      },
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Capture a PNG screenshot of the built-in browser page.',
    inputSchema: {
      type: 'object',
      properties: {
        fullPage: { type: 'boolean', description: 'Capture beyond viewport when true.' },
        ...TAB_ID_PROP,
        ...TARGET_PROP,
      },
    },
  },
  {
    name: 'browser_evaluate',
    description:
      'Evaluate a JavaScript expression in the built-in browser page context and return its JSON result. Supports $0 referencing the user-selected DOM element if any.',
    inputSchema: {
      type: 'object',
      required: ['expression'],
      properties: {
        expression: { type: 'string', description: 'JavaScript expression to evaluate.' },
        ...TAB_ID_PROP,
      },
    },
  },
  {
    name: 'browser_console',
    description: 'Read recent browser console logs and uncaught exceptions.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum log entries (default 30).' },
        level: { type: 'string', enum: ['log', 'info', 'warn', 'error', 'debug'], description: 'Filter by console level.' },
        ...TAB_ID_PROP,
      },
    },
  },
  {
    name: 'browser_wait',
    description: 'Wait for a duration in milliseconds, a CSS selector to appear, or specific text to appear on the page.',
    inputSchema: {
      type: 'object',
      properties: {
        ms: { type: 'number', description: 'Duration in milliseconds (when selector/text omitted).' },
        selector: { type: 'string', description: 'Wait until this CSS selector appears.' },
        text: { type: 'string', description: 'Wait until this text appears in document.body.innerText.' },
        timeoutMs: { type: 'number', description: 'Timeout in milliseconds (default 8000).' },
        ...TAB_ID_PROP,
      },
    },
  },
  {
    name: 'browser_go_back',
    description: 'Navigate back in the built-in browser history.',
    inputSchema: { type: 'object', properties: { ...TAB_ID_PROP } },
  },
  {
    name: 'browser_reload',
    description: 'Reload the current page in the built-in browser.',
    inputSchema: { type: 'object', properties: { ...TAB_ID_PROP } },
  },
];

/** 零依赖 stdio → Streamable HTTP MCP 桥接脚本（写入 storageRoot/runtime/browser-mcp-bridge.cjs）。 */
const STDIO_MCP_BRIDGE_SCRIPT = `'use strict';
const http = require('node:http');
const readline = require('node:readline');

const targetUrl = process.env.HALO_BROWSER_MCP_URL || process.env.HARNESS_BROWSER_MCP_URL;
const token = process.env.HALO_BROWSER_MCP_TOKEN || process.env.HARNESS_BROWSER_MCP_TOKEN || '';
const browserSessionId = (process.env.HALO_BROWSER_SESSION_ID || '').trim();

if (!targetUrl) {
  process.stderr.write('HALO_BROWSER_MCP_URL is not set\\n');
  process.exit(1);
}

const parsed = new URL(targetUrl);

function forward(line) {
  return new Promise((resolve) => {
    const body = Buffer.from(line, 'utf8');
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': String(body.length),
      'Authorization': 'Bearer ' + token,
    };
    if (browserSessionId) {
      headers['X-Halo-Browser-Session'] = browserSessionId;
    }
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          if (text) {
            process.stdout.write(text + '\\n');
          }
          resolve();
        });
      },
    );
    req.on('error', (err) => {
      try {
        const parsedReq = JSON.parse(line);
        if (parsedReq && parsedReq.id !== undefined) {
          process.stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsedReq.id,
              error: { code: -32000, message: 'Halo browser MCP bridge error: ' + err.message },
            }) + '\\n',
          );
        }
      } catch {}
      resolve();
    });
    req.end(body);
  });
}

let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  queue = queue.then(() => forward(trimmed));
});
rl.on('close', () => {
  queue.finally(() => process.exit(0));
});
`;

export async function ensureBrowserMcpBridgeScript(storageRoot: string): Promise<string> {
  const scriptPath = join(storageRoot, 'runtime', 'browser-mcp-bridge.cjs');
  await mkdir(dirname(scriptPath), { recursive: true });
  await writeFile(scriptPath, STDIO_MCP_BRIDGE_SCRIPT, 'utf8');
  return scriptPath;
}

export function buildBuiltinBrowserMcpConfig(params: {
  readonly mcpUrl: string;
  readonly token: string;
  readonly sessionId?: string;
  readonly bridgeScriptPath?: string;
  readonly nodeCommand?: string;
  readonly agents: readonly string[];
}): McpServerConfig {
  const scope = params.sessionId?.trim();
  if (params.bridgeScriptPath) {
    const command = params.nodeCommand || process.execPath;
    const isElectronExec = command === process.execPath && Boolean(process.versions.electron);
    return {
      id: BUILTIN_BROWSER_MCP_ID,
      name: BUILTIN_BROWSER_MCP_NAME,
      transport: 'stdio',
      command,
      args: [params.bridgeScriptPath],
      env: {
        HALO_BROWSER_MCP_URL: params.mcpUrl,
        HALO_BROWSER_MCP_TOKEN: params.token,
        ...(scope ? { HALO_BROWSER_SESSION_ID: scope } : {}),
        ...(isElectronExec ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
      enabled: true,
      agents: [...params.agents],
    };
  }
  const scopedUrl = scope
    ? `${params.mcpUrl}${params.mcpUrl.includes('?') ? '&' : '?'}session=${encodeURIComponent(scope)}`
    : params.mcpUrl;
  return {
    id: BUILTIN_BROWSER_MCP_ID,
    name: BUILTIN_BROWSER_MCP_NAME,
    transport: 'http',
    url: scopedUrl,
    headers: {
      Authorization: `Bearer ${params.token}`,
      ...(scope ? { 'X-Halo-Browser-Session': scope } : {}),
    },
    enabled: true,
    agents: [...params.agents],
  };
}

function readJsonBody(req: IncomingMessage, maxBytes = 1_048_576): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function isTargetResolver(
  source: EmbeddedBrowserManager | (() => EmbeddedBrowserManager) | BrowserMcpTargetResolver,
): source is BrowserMcpTargetResolver {
  return typeof source === 'object' && source !== null && 'resolveBrowser' in source && typeof source.resolveBrowser === 'function';
}

function extractScopeFromRequest(req: IncomingMessage): string | undefined {
  const headerVal = req.headers['x-halo-browser-session'];
  const headerScope = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (typeof headerScope === 'string' && headerScope.trim()) {
    return headerScope.trim().slice(0, 120);
  }
  try {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const queryScope = parsed.searchParams.get('session') ?? parsed.searchParams.get('tab');
    if (queryScope?.trim()) return queryScope.trim().slice(0, 120);
  } catch {
    // ignore malformed URL
  }
  return undefined;
}

export class BrowserMcpServer {
  readonly token: string;
  private server?: Server;
  private _url?: string;
  private starting?: Promise<string>;
  private readonly resolver: BrowserMcpTargetResolver;

  constructor(
    browserSource: EmbeddedBrowserManager | (() => EmbeddedBrowserManager) | BrowserMcpTargetResolver,
    private readonly options?: BrowserMcpServerOptions,
  ) {
    this.token = randomBytes(24).toString('hex');
    if (isTargetResolver(browserSource)) {
      this.resolver = browserSource;
    } else {
      const getSingle = (): EmbeddedBrowserManager =>
        typeof browserSource === 'function' ? browserSource() : browserSource;
      this.resolver = {
        resolveBrowser: () => ({ tabId: 'browser', browser: getSingle() }),
        listBrowsers: () => {
          const st = getSingle().getState();
          return [{ tabId: st.tabId ?? 'browser', active: true, status: st.status, url: st.url, title: st.title }];
        },
        onServerUrlChange: (url) => getSingle().setMcpUrl(url),
      };
    }
  }

  get url(): string | undefined {
    return this._url;
  }

  urlForScope(scopeId?: string): string | undefined {
    if (!this._url) return undefined;
    const trimmed = scopeId?.trim();
    if (!trimmed || trimmed === 'browser') return this._url;
    return `${this._url}?session=${encodeURIComponent(trimmed)}`;
  }

  async ensureStarted(): Promise<string> {
    if (this._url) return this._url;
    if (this.starting) return this.starting;
    this.starting = new Promise<string>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      server.once('error', (err) => {
        this.starting = undefined;
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          server.close();
          this.starting = undefined;
          reject(new Error('Failed to bind BrowserMcpServer'));
          return;
        }
        this.server = server;
        this._url = `http://127.0.0.1:${addr.port}/mcp`;
        this.resolver.onServerUrlChange?.(this._url);
        this.options?.log?.(`BrowserMcpServer listening at ${this._url}`);
        resolve(this._url);
      });
    });
    return this.starting;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this._url = undefined;
    this.starting = undefined;
    this.resolver.onServerUrlChange?.(undefined);
    if (!server) return;
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = (req.url || '/').split('?')[0];
    const requestScope = extractScopeFromRequest(req);
    if (req.method === 'GET' && urlPath === '/health') {
      // 严格只读：不得调用 resolveBrowser()，避免未鉴权探测触发懒创建浏览器实例或抢占 tabOwnerSession
      const tabs = this.resolver.listBrowsers?.() ?? [];
      const matched = requestScope
        ? tabs.find((tab) => tab.tabId === requestScope || tab.ownerSession === requestScope)
        : (tabs.find((tab) => tab.active) ?? tabs[0]);
      sendJson(res, 200, {
        ok: true,
        tabCount: tabs.length,
        ...(matched ? { tabId: matched.tabId, browser: matched.status } : {}),
      });
      return;
    }

    if (req.method !== 'POST' || urlPath !== '/mcp') {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    const auth = req.headers.authorization ?? '';
    const expectedHash = createHash('sha256').update(`Bearer ${this.token}`).digest();
    const actualHash = createHash('sha256').update(auth).digest();
    if (!timingSafeEqual(expectedHash, actualHash)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    let body: JsonRpcRequest;
    try {
      body = (await readJsonBody(req)) as JsonRpcRequest;
    } catch {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    const { id, method, params } = body;
    if (!method) {
      sendJson(res, 400, { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid request' } });
      return;
    }

    // 通知类消息无需响应体
    if (method === 'notifications/initialized' || id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    try {
      if (method === 'initialize') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: {
              name: BUILTIN_BROWSER_MCP_NAME,
              version: this.options?.version ?? '1.0.0',
            },
            instructions: BUILTIN_BROWSER_MCP_INSTRUCTIONS,
          },
        });
        return;
      }

      if (method === 'ping') {
        sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: { tools: BROWSER_MCP_TOOLS },
        });
        return;
      }

      if (method === 'tools/call') {
        const toolName = typeof params?.name === 'string' ? params.name : '';
        const toolArgs = (params?.arguments as Record<string, unknown> | undefined) ?? {};
        const result = await this.callTool(toolName, toolArgs, requestScope);
        sendJson(res, 200, { jsonrpc: '2.0', id, result });
        return;
      }

      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: msg },
      });
    }
  }

  private buildChromeRelaySummary() {
    const relay = this.options?.chromeRelay;
    if (!relay) {
      return { running: false, connected: false, groupCount: 0, groups: [] };
    }
    const status = relay.getStatus();
    return {
      running: status.running,
      connected: status.connected,
      ...(status.port !== undefined ? { port: status.port } : {}),
      groupCount: status.groupCount,
      groups: status.groups,
    };
  }

  private async callChromeRelayTool(
    name: string,
    args: Record<string, unknown>,
    scopeId: string,
  ): Promise<{ readonly content: readonly Record<string, unknown>[]; readonly isError?: boolean }> {
    const relay = this.options?.chromeRelay;
    if (!relay || !relay.getStatus().connected) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Chrome relay extension is not connected. Open the Halo browser toolbar (or Settings), enable Chrome Relay takeover, and connect the Halo Chrome extension to drive your logged-in Chrome browser.',
          },
        ],
      };
    }

    let action: ChromeRelayAction | undefined;
    let params: Record<string, unknown> = {};
    switch (name) {
      case 'browser_navigate':
        action = 'open';
        params = { url: typeof args.url === 'string' ? args.url : '' };
        break;
      case 'browser_snapshot':
        action = 'snapshot';
        params = {
          interactive: true,
          ...(typeof args.maxElements === 'number' ? { maxElements: args.maxElements } : {}),
        };
        break;
      case 'browser_click':
        action = 'click';
        params = {
          ...(typeof args.ref === 'string' ? { ref: args.ref } : {}),
          ...(typeof args.selector === 'string' ? { selector: args.selector } : {}),
          ...(typeof args.x === 'number' ? { x: args.x } : {}),
          ...(typeof args.y === 'number' ? { y: args.y } : {}),
          ...(args.button === 'left' || args.button === 'middle' || args.button === 'right'
            ? { button: args.button }
            : {}),
          ...(args.doubleClick === true ? { doubleClick: true } : {}),
        };
        break;
      case 'browser_type':
        action = 'type';
        params = {
          ...(typeof args.ref === 'string' ? { ref: args.ref } : {}),
          ...(typeof args.selector === 'string' ? { selector: args.selector } : {}),
          text: typeof args.text === 'string' ? args.text : '',
          ...(args.clear === true ? { clear: true } : {}),
          ...(args.submit === true ? { submit: true } : {}),
        };
        break;
      case 'browser_screenshot':
        action = 'screenshot';
        params = {};
        break;
      case 'browser_list_tabs':
        action = 'listTabs';
        params = {};
        break;
      case 'browser_close_tab':
        action = 'closeGroup';
        params = {};
        break;
      default:
        return {
          isError: true,
          content: [{ type: 'text', text: `Tool "${name}" is not supported with target="chrome".` }],
        };
    }

    try {
      const result = await relay.sendCommand(scopeId, action, params);
      if (action === 'screenshot' && result && typeof result === 'object') {
        const record = result as Record<string, unknown>;
        if (typeof record.dataBase64 === 'string' && record.dataBase64.length > 0) {
          const { dataBase64, ...meta } = record;
          const mimeType = typeof record.mimeType === 'string' && record.mimeType ? record.mimeType : 'image/png';
          return {
            content: [
              { type: 'image', data: dataBase64, mimeType },
              { type: 'text', text: JSON.stringify(meta, null, 2) },
            ],
          };
        }
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
      };
    }
  }

  private async callTool(
    name: string,
    args: Record<string, unknown>,
    requestScope?: string,
  ): Promise<{ readonly content: readonly Record<string, unknown>[]; readonly isError?: boolean }> {
    const explicitTabId = typeof args.tabId === 'string' && args.tabId.trim() ? args.tabId.trim() : undefined;
    const effectiveScope = explicitTabId ?? requestScope;
    const targetMode = args.target === 'chrome' ? 'chrome' : 'embedded';

    if (targetMode === 'chrome') {
      const checkTarget = this.resolver.resolveBrowser(requestScope);
      if (!checkTarget.browser.isAiEnabled()) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'AI browser control is currently disabled by the user in Halo.' }],
        };
      }
      return this.callChromeRelayTool(name, args, effectiveScope ?? 'default');
    }

    if (name === 'browser_list_tabs') {
      const defaultTarget = this.resolver.resolveBrowser(requestScope);
      if (!defaultTarget.browser.isAiEnabled()) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'AI browser control is currently disabled by the user in Halo.' }],
        };
      }
      const tabs = this.resolver.listBrowsers?.() ?? [
        {
          tabId: defaultTarget.tabId,
          active: true,
          status: defaultTarget.browser.getState().status,
          url: defaultTarget.browser.getState().url,
          title: defaultTarget.browser.getState().title,
        },
      ];
      return {
        content: [{ type: 'text', text: JSON.stringify({ currentTabId: defaultTarget.tabId, tabs }, null, 2) }],
      };
    }

    if (name === 'browser_new_tab') {
      const checkTarget = this.resolver.resolveBrowser(requestScope);
      if (!checkTarget.browser.isAiEnabled()) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'AI browser control is currently disabled by the user in Halo.' }],
        };
      }
      if (!this.resolver.createIsolatedBrowser) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Creating additional isolated browser tabs is not supported in this host.' }],
        };
      }
      const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : undefined;
      const created = this.resolver.createIsolatedBrowser({
        ...(label ? { label } : {}),
        ...(requestScope ? { ownerSession: requestScope } : {}),
      });
      const url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : undefined;
      if (url) {
        const nav = await created.browser.aiNavigate(url);
        return {
          content: [{ type: 'text', text: JSON.stringify({ tabId: created.tabId, ...nav, status: created.browser.getState().status }, null, 2) }],
        };
      }
      const st = created.browser.getState();
      return {
        content: [{ type: 'text', text: JSON.stringify({ tabId: created.tabId, status: st.status, url: st.url, title: st.title }, null, 2) }],
      };
    }

    if (name === 'browser_close_tab') {
      const target = this.resolver.resolveBrowser(effectiveScope);
      if (!target.browser.isAiEnabled()) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'AI browser control is currently disabled by the user in Halo.' }],
        };
      }
      if (this.resolver.closeBrowser) {
        const closed = await this.resolver.closeBrowser(target.tabId);
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: closed, tabId: target.tabId }) }],
        };
      }
      await target.browser.stop();
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, tabId: target.tabId }) }],
      };
    }

    const { tabId, browser } = this.resolver.resolveBrowser(effectiveScope);
    if (!browser.isAiEnabled()) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'AI browser control is currently disabled by the user in Halo.' }],
      };
    }

    try {
      switch (name) {
        case 'browser_status': {
          const st = browser.getState();
          const selectedElement = browser.getSelectedElementSummary();
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    tabId,
                    ...(st.ownerSession ? { ownerSession: st.ownerSession } : {}),
                    status: st.status,
                    url: st.url,
                    title: st.title,
                    viewport: { width: st.viewportWidth, height: st.viewportHeight, preset: st.viewportPreset },
                    consoleErrors: st.consoleLogs.filter((l) => l.level === 'error').length,
                    cdpUrl: st.cdpUrl,
                    chromeRelay: this.buildChromeRelaySummary(),
                    ...(selectedElement ? { selectedElement } : {}),
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        case 'browser_selected_element': {
          const detail = await browser.aiGetSelectedElement();
          return {
            content: [{ type: 'text', text: JSON.stringify(detail, null, 2) }],
          };
        }
        case 'browser_navigate': {
          const url = typeof args.url === 'string' ? args.url : '';
          const res = await browser.aiNavigate(url);
          return {
            content: [{ type: 'text', text: JSON.stringify({ tabId, ...res }, null, 2) }],
          };
        }
        case 'browser_snapshot': {
          const maxElements = typeof args.maxElements === 'number' ? args.maxElements : 60;
          const snap = await browser.aiSnapshot(maxElements);
          return {
            content: [{ type: 'text', text: JSON.stringify(snap, null, 2) }],
          };
        }
        case 'browser_click': {
          const button =
            args.button === 'right' || args.button === 'middle' || args.button === 'left' ? args.button : undefined;
          const res = await browser.aiClick({
            ...(typeof args.ref === 'string' ? { ref: args.ref } : {}),
            ...(typeof args.selector === 'string' ? { selector: args.selector } : {}),
            ...(typeof args.x === 'number' ? { x: args.x } : {}),
            ...(typeof args.y === 'number' ? { y: args.y } : {}),
            ...(button ? { button } : {}),
            ...(args.doubleClick === true ? { doubleClick: true } : {}),
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(res) }],
          };
        }
        case 'browser_type': {
          const text = typeof args.text === 'string' ? args.text : '';
          const res = await browser.aiType({
            ...(typeof args.ref === 'string' ? { ref: args.ref } : {}),
            ...(typeof args.selector === 'string' ? { selector: args.selector } : {}),
            text,
            ...(args.clear === true ? { clear: true } : {}),
            ...(args.submit === true ? { submit: true } : {}),
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(res) }],
          };
        }
        case 'browser_press_key': {
          const key = typeof args.key === 'string' ? args.key : '';
          await browser.aiPressKey({
            key,
            ...(typeof args.modifiers === 'number' ? { modifiers: args.modifiers } : {}),
          });
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, key }) }] };
        }
        case 'browser_scroll': {
          await browser.aiScroll({
            ...(typeof args.deltaY === 'number' ? { deltaY: args.deltaY } : {}),
            ...(typeof args.deltaX === 'number' ? { deltaX: args.deltaX } : {}),
            ...(typeof args.selector === 'string' ? { selector: args.selector } : {}),
          });
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
        }
        case 'browser_screenshot': {
          const shot = await browser.aiScreenshot({
            ...(args.fullPage === true ? { fullPage: true } : {}),
          });
          return {
            content: [
              { type: 'image', data: shot.data, mimeType: shot.mimeType },
              {
                type: 'text',
                text: JSON.stringify({ tabId, url: shot.url, title: shot.title, width: shot.width, height: shot.height }),
              },
            ],
          };
        }
        case 'browser_evaluate': {
          const expression = typeof args.expression === 'string' ? args.expression : '';
          const res = await browser.aiEvaluate(expression);
          if (res.error) {
            return { isError: true, content: [{ type: 'text', text: res.error }] };
          }
          return {
            content: [{ type: 'text', text: JSON.stringify(res.value ?? null, null, 2) }],
          };
        }
        case 'browser_console': {
          const logs = browser.aiConsole({
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
            ...(typeof args.level === 'string' ? { level: args.level } : {}),
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(logs, null, 2) }],
          };
        }
        case 'browser_wait': {
          const res = await browser.aiWait({
            ...(typeof args.ms === 'number' ? { ms: args.ms } : {}),
            ...(typeof args.selector === 'string' ? { selector: args.selector } : {}),
            ...(typeof args.text === 'string' ? { text: args.text } : {}),
            ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(res) }],
          };
        }
        case 'browser_go_back': {
          const res = await browser.goBack();
          return { content: [{ type: 'text', text: JSON.stringify(res) }] };
        }
        case 'browser_reload': {
          const res = await browser.reload();
          return { content: [{ type: 'text', text: JSON.stringify(res) }] };
        }
        default:
          return { isError: true, content: [{ type: 'text', text: `Unknown browser tool: ${name}` }] };
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
      };
    }
  }
}
