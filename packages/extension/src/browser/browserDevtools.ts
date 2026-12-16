/**
 * 内置浏览器 DevTools Console & Network 模块：
 * - Console 日志缓冲、REPL 求值、对象属性懒加载与无副作用补全；
 * - Network 请求环形缓冲、响应体拉取；
 * - `Runtime.*`、`Log.*`、`Network.*` CDP 事件处理。
 */
import type {
  BrowserConsoleEntry,
  BrowserConsoleFormattedSegment,
  BrowserConsoleLevel,
  BrowserConsoleProperty,
  BrowserNetworkEntry,
} from '@harness-deck/shared';
import type { CdpClient } from './CdpClient.ts';
import type { BrowserDomInspector } from './browserDomInspector.ts';
import {
  cdpPropertyDescriptorsToProperties,
  cdpRemoteObjectToArg,
  extractCompletionTarget,
  extractConsoleTable,
  extractStackFrames,
  formatArgText,
  formatConsoleArgs,
} from './consoleFormat.ts';

export const MAX_CONSOLE_LOGS = 500;
const CONSOLE_OBJECT_GROUP = 'halo-console';
const COMMAND_LINE_COMPLETIONS = [
  '$',
  '$$',
  '$x',
  '$0',
  '$_',
  'clear',
  'copy',
  'dir',
  'dirxml',
  'keys',
  'values',
  'table',
  'inspect',
  'getEventListeners',
] as const;
const MAX_NETWORK_REQUESTS = 120;
const MAX_NETWORK_BODY_CHARS = 200_000;
const NETWORK_EMIT_DEBOUNCE_MS = 200;
const CONSOLE_EMIT_DEBOUNCE_MS = 120;

interface MutableNetworkEntry {
  requestId: string;
  url: string;
  method: string;
  resourceType: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  protocol?: string;
  fromCache?: boolean;
  encodedDataLength?: number;
  durationMs?: number;
  startedAt: number;
  startMonoSec?: number;
  finished: boolean;
  failed?: boolean;
  errorText?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string;
}

export interface BrowserDevtoolsHost {
  readonly getClient: () => CdpClient | undefined;
  readonly isDisposed: () => boolean;
  readonly emitState: () => void;
  readonly scheduleCrispFrame: (delayMs: number) => void;
  readonly domInspector: BrowserDomInspector;
}

export function normalizeCdpHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 40) break;
    out[k] = typeof v === 'string' ? v.slice(0, 500) : String(v ?? '').slice(0, 500);
    count += 1;
  }
  return count > 0 ? out : undefined;
}

export class BrowserDevtools {
  private consoleLogs: BrowserConsoleEntry[] = [];
  private consoleSeq = 0;
  private consoleGroupStack: number[] = [];
  private preserveConsoleLog = false;
  private networkMap = new Map<string, MutableNetworkEntry>();
  private networkOrder: string[] = [];
  private networkEmitTimer?: ReturnType<typeof setTimeout>;
  private consoleEmitTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly host: BrowserDevtoolsHost) {}

  getConsoleLogs(): BrowserConsoleEntry[] {
    return [...this.consoleLogs];
  }

  getFilteredConsoleLogs(args?: { readonly limit?: number; readonly level?: string }): readonly BrowserConsoleEntry[] {
    const limit = Math.max(1, Math.min(MAX_CONSOLE_LOGS, args?.limit ?? 30));
    const filtered = args?.level
      ? this.consoleLogs.filter((entry) => entry.level === args.level)
      : this.consoleLogs;
    return filtered.slice(-limit);
  }

  getPreserveConsoleLog(): boolean {
    return this.preserveConsoleLog;
  }

  getNetworkRequests(): BrowserNetworkEntry[] {
    return this.networkOrder
      .map((id) => this.networkMap.get(id))
      .filter((entry): entry is MutableNetworkEntry => Boolean(entry))
      .map(({ startMonoSec: _ignore, ...rest }): BrowserNetworkEntry => ({ ...rest }));
  }

  setConsoleOptions(options: { readonly preserveLog: boolean }): void {
    if (this.preserveConsoleLog === options.preserveLog) return;
    this.preserveConsoleLog = options.preserveLog;
    this.host.emitState();
  }

  clearConsole(): void {
    this.consoleLogs = [];
    this.consoleGroupStack = [];
    void this.host
      .getClient()
      ?.send('Runtime.releaseObjectGroup', { objectGroup: CONSOLE_OBJECT_GROUP })
      .catch(() => undefined);
    this.host.emitState();
  }

  clearNetwork(): void {
    this.networkMap.clear();
    this.networkOrder = [];
    this.host.emitState();
  }

  async getNetworkBody(requestId: string): Promise<{
    readonly requestId: string;
    readonly body?: string;
    readonly base64Encoded?: boolean;
    readonly error?: string;
  }> {
    const client = this.host.getClient();
    if (!client?.connected) {
      return { requestId, error: 'Browser is not running' };
    }
    try {
      const res = await client.send<{ body?: string; base64Encoded?: boolean }>(
        'Network.getResponseBody',
        { requestId },
        6_000,
      );
      const rawBody = typeof res.body === 'string' ? res.body : '';
      const truncated =
        rawBody.length > MAX_NETWORK_BODY_CHARS
          ? `${rawBody.slice(0, MAX_NETWORK_BODY_CHARS)}\n… [truncated]`
          : rawBody;
      return {
        requestId,
        body: truncated,
        base64Encoded: Boolean(res.base64Encoded),
      };
    } catch (error) {
      return {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async evalConsole(expression: string, selectedSelector?: string): Promise<void> {
    const trimmed = expression.trim();
    if (!trimmed) return;
    this.pushConsole('info', trimmed, { kind: 'command' });
    const client = this.host.getClient();
    if (!client?.connected) {
      this.pushConsole('error', 'Browser is not running', { kind: 'exception' });
      return;
    }

    const selector = selectedSelector?.trim() || this.host.domInspector.getSelectedSelector();
    const usesDollarZero = /(?:^|[^.\w$])\$0(?![\w$])/u.test(trimmed);
    const isBareObjectLiteral =
      trimmed.startsWith('{') &&
      trimmed.endsWith('}') &&
      !trimmed.includes(';') &&
      !/\b(?:return|const|let|var|if|for|while|function|class|try|throw)\b/u.test(trimmed);
    const bodyExpr = isBareObjectLiteral ? `(${trimmed})` : trimmed;
    const evalExpr =
      usesDollarZero && (selector || this.host.domInspector.getSelectedElement())
        ? `${this.host.domInspector.buildDollarZeroPrelude(selector)}${bodyExpr}`
        : bodyExpr;

    try {
      const res = await client.send<{
        result?: Record<string, unknown>;
        exceptionDetails?: {
          text?: unknown;
          url?: unknown;
          lineNumber?: unknown;
          columnNumber?: unknown;
          exception?: unknown;
          stackTrace?: unknown;
        };
      }>(
        'Runtime.evaluate',
        {
          expression: evalExpr,
          awaitPromise: true,
          returnByValue: false,
          generatePreview: true,
          includeCommandLineAPI: true,
          replMode: true,
          objectGroup: CONSOLE_OBJECT_GROUP,
        },
        8_000,
      );
      if (res.exceptionDetails) {
        const exceptionArg = res.exceptionDetails.exception
          ? cdpRemoteObjectToArg(res.exceptionDetails.exception)
          : undefined;
        const stackTrace = extractStackFrames(res.exceptionDetails.stackTrace, {
          url: res.exceptionDetails.url,
          lineNumber: res.exceptionDetails.lineNumber,
          columnNumber: res.exceptionDetails.columnNumber,
        });
        const errText = (
          exceptionArg?.description ||
          (typeof res.exceptionDetails.text === 'string' ? res.exceptionDetails.text : '') ||
          'Evaluation error'
        ).slice(0, 2_000);
        this.pushConsole('error', errText, {
          kind: 'exception',
          ...(exceptionArg ? { args: [exceptionArg] } : {}),
          ...(stackTrace[0] ? { source: stackTrace[0] } : {}),
          ...(stackTrace.length > 0 ? { stackTrace } : {}),
        });
        return;
      }
      const arg = cdpRemoteObjectToArg(res.result);
      const formattedText = arg.type === 'string' ? JSON.stringify(arg.value ?? '') : formatArgText(arg, true);
      this.pushConsole('log', formattedText.slice(0, 2_000), {
        kind: 'result',
        args: [arg],
      });
      this.host.scheduleCrispFrame(120);
    } catch (error) {
      this.pushConsole('error', (error instanceof Error ? error.message : String(error)).slice(0, 2_000), {
        kind: 'exception',
      });
    }
  }

  async getConsoleObject(objectId: string): Promise<{
    readonly objectId: string;
    readonly properties?: readonly BrowserConsoleProperty[];
    readonly error?: string;
  }> {
    const client = this.host.getClient();
    if (!client?.connected) {
      return { objectId, error: 'Browser is not running' };
    }
    try {
      const res = await client.send<{
        result?: unknown;
        internalProperties?: unknown;
      }>(
        'Runtime.getProperties',
        {
          objectId,
          ownProperties: true,
          accessorPropertiesOnly: false,
          generatePreview: true,
        },
        5_000,
      );
      const properties = cdpPropertyDescriptorsToProperties(res.result, res.internalProperties);
      const entriesIdx = properties.findIndex((p) => p.internal && p.name === '[[Entries]]' && p.value.objectId);
      if (entriesIdx >= 0) {
        const entriesProp = properties[entriesIdx]!;
        const entriesRes = await client
          .send<{ result?: unknown }>(
            'Runtime.getProperties',
            {
              objectId: entriesProp.value.objectId!,
              ownProperties: true,
              generatePreview: true,
            },
            3_000,
          )
          .catch(() => undefined);
        if (entriesRes?.result) {
          const entryItems = cdpPropertyDescriptorsToProperties(entriesRes.result).filter((p) => /^\d+$/u.test(p.name));
          if (entryItems.length > 0) {
            properties[entriesIdx] = {
              ...entriesProp,
              value: {
                ...entriesProp.value,
                preview: entryItems,
              },
            };
          }
        }
      }
      return { objectId, properties };
    } catch (error) {
      return {
        objectId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async completeConsole(
    expression: string,
    selectedSelector?: string,
  ): Promise<{ readonly prefix: string; readonly items: readonly string[] }> {
    const target = extractCompletionTarget(expression);
    if (!target) return { prefix: '', items: [] };
    if (!target.receiver && !target.prefix) return { prefix: '', items: [] };

    const client = this.host.getClient();
    if (!client?.connected) {
      return { prefix: target.prefix, items: [] };
    }

    const selector = selectedSelector?.trim() || this.host.domInspector.getSelectedSelector();
    let targetExpr = 'globalThis';
    let needsDollarZero = false;
    if (target.receiver) {
      if (target.receiver === '$0' || target.receiver.startsWith('$0.')) {
        if (!selector) return { prefix: target.prefix, items: [] };
        needsDollarZero = true;
      }
      targetExpr = target.receiver;
    }

    const helperExpr = `(() => {
      ${needsDollarZero ? `var $0 = document.querySelector(${JSON.stringify(selector)});` : ''}
      var target = ${targetExpr};
      if (target === null || target === undefined) return [];
      var obj = typeof target === 'object' || typeof target === 'function' ? target : Object(target);
      var prefix = ${JSON.stringify(target.prefix)};
      var seen = new Set();
      var cur = obj;
      for (var depth = 0; cur && depth < 4; depth += 1) {
        var names = Object.getOwnPropertyNames(cur);
        for (var i = 0; i < names.length; i += 1) {
          var key = names[i];
          if (key === '__proto__') continue;
          if (!prefix || key.startsWith(prefix)) seen.add(key);
        }
        cur = Object.getPrototypeOf(cur);
      }
      return Array.from(seen).slice(0, 60);
    })()`;

    try {
      const res = await client.send<{ result?: { value?: unknown } }>(
        'Runtime.evaluate',
        {
          expression: helperExpr,
          returnByValue: true,
          awaitPromise: false,
          throwOnSideEffect: true,
        },
        1_500,
      );
      const rawItems = Array.isArray(res.result?.value)
        ? res.result.value.filter((v): v is string => typeof v === 'string')
        : [];
      const merged = new Set<string>(rawItems);
      if (!target.receiver) {
        for (const cmd of COMMAND_LINE_COMPLETIONS) {
          if (cmd.startsWith(target.prefix)) merged.add(cmd);
        }
      }
      const items = [...merged].sort((a, b) => a.localeCompare(b)).slice(0, 30);
      return { prefix: target.prefix, items };
    } catch {
      return { prefix: target.prefix, items: [] };
    }
  }

  handleMainFrameNavigated(client: CdpClient, frameUrl: string, prevCommittedFrameUrl: string): void {
    if (frameUrl !== 'about:blank') {
      if (this.preserveConsoleLog) {
        if (prevCommittedFrameUrl !== 'about:blank' || this.consoleLogs.length > 0) {
          this.pushConsole('info', `Navigated to ${frameUrl}`, { kind: 'browser' });
        }
      } else if (this.consoleLogs.length > 0 || this.consoleGroupStack.length > 0) {
        this.consoleLogs = [];
        this.consoleGroupStack = [];
        void client
          .send('Runtime.releaseObjectGroup', { objectGroup: CONSOLE_OBJECT_GROUP })
          .catch(() => undefined);
      }
    }
  }

  wireCdpEvents(client: CdpClient): void {
    client.on('Runtime.consoleAPICalled', (params) => {
      const rawType = typeof params.type === 'string' ? params.type : 'log';
      if (rawType === 'clear') {
        if (!this.preserveConsoleLog) {
          this.consoleLogs = [];
          this.consoleGroupStack = [];
          void client
            .send('Runtime.releaseObjectGroup', { objectGroup: CONSOLE_OBJECT_GROUP })
            .catch(() => undefined);
          this.pushConsole('info', 'Console was cleared', { kind: 'browser' });
        }
        return;
      }
      if (rawType === 'endGroup') {
        this.consoleGroupStack.pop();
        return;
      }

      const level: BrowserConsoleLevel =
        rawType === 'error' || rawType === 'assert'
          ? 'error'
          : rawType === 'warning'
            ? 'warn'
            : rawType === 'info'
              ? 'info'
              : rawType === 'debug'
                ? 'debug'
                : 'log';

      const rawArgs = Array.isArray(params.args) ? params.args : [];
      const args = rawArgs.map((item) => cdpRemoteObjectToArg(item));
      const stackFrames = extractStackFrames(params.stackTrace);
      const source = stackFrames[0];
      const groupDepth = this.consoleGroupStack.length;
      const parentGroupId = this.consoleGroupStack.at(-1);
      const timestamp =
        typeof params.timestamp === 'number' && Number.isFinite(params.timestamp) && params.timestamp > 1e12
          ? Math.round(params.timestamp)
          : Date.now();

      if (rawType === 'startGroup' || rawType === 'startGroupCollapsed') {
        const kind = rawType === 'startGroupCollapsed' ? 'groupCollapsed' : 'group';
        const { text, formatted } = formatConsoleArgs(args);
        const nextGroupId = this.consoleSeq + 1;
        const entry = this.pushConsole(
          level,
          text || 'console.group',
          {
            kind,
            ...(args.length > 0 ? { args } : {}),
            ...(formatted ? { formatted } : {}),
            ...(source ? { source } : {}),
            ...(groupDepth > 0 ? { groupDepth } : {}),
            groupId: nextGroupId,
            ...(parentGroupId !== undefined ? { parentGroupId } : {}),
          },
          timestamp,
        );
        this.consoleGroupStack.push(entry.id);
        return;
      }

      const { text: baseText, formatted: baseFormatted } = formatConsoleArgs(args);
      if (rawType === 'table') {
        const table = extractConsoleTable(args[0]);
        this.pushConsole(
          level,
          baseText || 'console.table',
          {
            kind: 'table',
            ...(table ? { table } : {}),
            ...(args.length > 0 ? { args } : {}),
            ...(baseFormatted ? { formatted: baseFormatted } : {}),
            ...(source ? { source } : {}),
            ...(groupDepth > 0 ? { groupDepth } : {}),
            ...(parentGroupId !== undefined ? { parentGroupId } : {}),
          },
          timestamp,
        );
        return;
      }

      const needsPrefix = rawType === 'assert' && !baseText.startsWith('Assertion failed');
      const text = needsPrefix
        ? (baseText ? `Assertion failed: ${baseText}` : 'Assertion failed')
        : rawType === 'trace' && !baseText
          ? 'console.trace'
          : baseText;
      if (!text && args.length === 0) return;

      const formatted =
        needsPrefix && baseFormatted
          ? ([{ text: 'Assertion failed: ' }, ...baseFormatted] as readonly BrowserConsoleFormattedSegment[])
          : baseFormatted;
      const includeStack =
        (rawType === 'error' || rawType === 'assert' || rawType === 'warning' || rawType === 'trace') &&
        stackFrames.length > 0;

      this.pushConsole(
        level,
        text,
        {
          kind: 'console',
          ...(args.length > 0 ? { args } : {}),
          ...(formatted ? { formatted } : {}),
          ...(source ? { source } : {}),
          ...(includeStack ? { stackTrace: stackFrames } : {}),
          ...(groupDepth > 0 ? { groupDepth } : {}),
          ...(parentGroupId !== undefined ? { parentGroupId } : {}),
        },
        timestamp,
      );
    });

    client.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails as
        | {
            text?: unknown;
            url?: unknown;
            lineNumber?: unknown;
            columnNumber?: unknown;
            exception?: unknown;
            stackTrace?: unknown;
          }
        | undefined;
      const exceptionArg = details?.exception ? cdpRemoteObjectToArg(details.exception) : undefined;
      const stackFrames = extractStackFrames(details?.stackTrace, {
        url: details?.url,
        lineNumber: details?.lineNumber,
        columnNumber: details?.columnNumber,
      });
      const source = stackFrames[0];
      const groupDepth = this.consoleGroupStack.length;
      const parentGroupId = this.consoleGroupStack.at(-1);
      const text = (
        exceptionArg?.description ||
        (typeof details?.text === 'string' ? details.text : '') ||
        'Uncaught exception'
      ).slice(0, 2_000);
      this.pushConsole('error', text, {
        kind: 'exception',
        ...(exceptionArg ? { args: [exceptionArg] } : {}),
        ...(source ? { source } : {}),
        ...(stackFrames.length > 0 ? { stackTrace: stackFrames } : {}),
        ...(groupDepth > 0 ? { groupDepth } : {}),
        ...(parentGroupId !== undefined ? { parentGroupId } : {}),
      });
    });

    client.on('Log.entryAdded', (params) => {
      const entry = params.entry as
        | {
            level?: unknown;
            text?: unknown;
            url?: unknown;
            lineNumber?: unknown;
            stackTrace?: unknown;
            timestamp?: unknown;
          }
        | undefined;
      if (!entry) return;
      const text = typeof entry.text === 'string' ? entry.text.trim().slice(0, 2_000) : '';
      if (!text) return;
      const level: BrowserConsoleLevel =
        entry.level === 'error'
          ? 'error'
          : entry.level === 'warning'
            ? 'warn'
            : entry.level === 'info'
              ? 'info'
              : entry.level === 'verbose'
                ? 'debug'
                : 'log';
      const stackFrames = extractStackFrames(entry.stackTrace, {
        url: entry.url,
        lineNumber: entry.lineNumber,
      });
      const source = stackFrames[0];
      const groupDepth = this.consoleGroupStack.length;
      const parentGroupId = this.consoleGroupStack.at(-1);
      const timestamp =
        typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) && entry.timestamp > 1e12
          ? Math.round(entry.timestamp)
          : Date.now();
      this.pushConsole(
        level,
        text,
        {
          kind: 'browser',
          ...(source ? { source } : {}),
          ...(stackFrames.length > 0 ? { stackTrace: stackFrames } : {}),
          ...(groupDepth > 0 ? { groupDepth } : {}),
          ...(parentGroupId !== undefined ? { parentGroupId } : {}),
        },
        timestamp,
      );
    });

    client.on('Network.requestWillBeSent', (params) => {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const request = params.request as { url?: string; method?: string; headers?: unknown; postData?: string } | undefined;
      if (!requestId || !request?.url) return;
      if (request.url.startsWith('data:') && request.url.length > 512) return;
      const startedAt =
        typeof params.wallTime === 'number' && Number.isFinite(params.wallTime)
          ? Math.round(params.wallTime * 1_000)
          : Date.now();
      const startMonoSec = typeof params.timestamp === 'number' ? params.timestamp : undefined;
      const resourceType = typeof params.type === 'string' && params.type ? params.type : 'Other';
      const requestHeaders = normalizeCdpHeaders(request.headers);
      const postData = typeof request.postData === 'string' ? request.postData.slice(0, 20_000) : undefined;
      const entry: MutableNetworkEntry = {
        requestId,
        url: request.url.slice(0, 2_048),
        method: (request.method || 'GET').toUpperCase(),
        resourceType,
        startedAt,
        ...(startMonoSec !== undefined ? { startMonoSec } : {}),
        finished: false,
        ...(requestHeaders ? { requestHeaders } : {}),
        ...(postData ? { postData } : {}),
      };
      if (!this.networkMap.has(requestId)) {
        this.networkOrder.push(requestId);
        while (this.networkOrder.length > MAX_NETWORK_REQUESTS) {
          const oldest = this.networkOrder.shift();
          if (oldest) this.networkMap.delete(oldest);
        }
      }
      this.networkMap.set(requestId, entry);
      this.scheduleNetworkEmit();
    });

    client.on('Network.responseReceived', (params) => {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const response = params.response as {
        status?: number;
        statusText?: string;
        mimeType?: string;
        protocol?: string;
        fromDiskCache?: boolean;
        fromServiceWorker?: boolean;
        headers?: unknown;
      } | undefined;
      if (!requestId || !response) return;
      const entry = this.networkMap.get(requestId);
      if (!entry) return;
      if (typeof response.status === 'number') entry.status = response.status;
      if (typeof response.statusText === 'string') entry.statusText = response.statusText;
      if (typeof response.mimeType === 'string') entry.mimeType = response.mimeType;
      if (typeof response.protocol === 'string') entry.protocol = response.protocol;
      if (response.fromDiskCache || response.fromServiceWorker) entry.fromCache = true;
      const responseHeaders = normalizeCdpHeaders(response.headers);
      if (responseHeaders) entry.responseHeaders = responseHeaders;
      if (typeof params.type === 'string' && params.type) entry.resourceType = params.type;
      this.scheduleNetworkEmit();
    });

    client.on('Network.loadingFinished', (params) => {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const entry = requestId ? this.networkMap.get(requestId) : undefined;
      if (!entry) return;
      entry.finished = true;
      if (typeof params.encodedDataLength === 'number') {
        entry.encodedDataLength = Math.max(0, Math.round(params.encodedDataLength));
      }
      if (typeof params.timestamp === 'number' && entry.startMonoSec !== undefined) {
        entry.durationMs = Math.max(0, Math.round((params.timestamp - entry.startMonoSec) * 1_000));
      }
      this.scheduleNetworkEmit();
    });

    client.on('Network.loadingFailed', (params) => {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const entry = requestId ? this.networkMap.get(requestId) : undefined;
      if (!entry) return;
      entry.finished = true;
      entry.failed = true;
      entry.errorText = typeof params.errorText === 'string' ? params.errorText : 'Request failed';
      if (typeof params.timestamp === 'number' && entry.startMonoSec !== undefined) {
        entry.durationMs = Math.max(0, Math.round((params.timestamp - entry.startMonoSec) * 1_000));
      }
      this.scheduleNetworkEmit();
    });
  }

  cancelPendingEmits(): void {
    if (this.networkEmitTimer) {
      clearTimeout(this.networkEmitTimer);
      this.networkEmitTimer = undefined;
    }
    if (this.consoleEmitTimer) {
      clearTimeout(this.consoleEmitTimer);
      this.consoleEmitTimer = undefined;
    }
  }

  private scheduleNetworkEmit(): void {
    if (this.host.isDisposed() || this.networkEmitTimer) return;
    this.networkEmitTimer = setTimeout(() => {
      this.networkEmitTimer = undefined;
      if (!this.host.isDisposed()) this.host.emitState();
    }, NETWORK_EMIT_DEBOUNCE_MS);
  }

  private scheduleConsoleEmit(): void {
    if (this.host.isDisposed() || this.consoleEmitTimer) return;
    this.consoleEmitTimer = setTimeout(() => {
      this.consoleEmitTimer = undefined;
      if (!this.host.isDisposed()) this.host.emitState();
    }, CONSOLE_EMIT_DEBOUNCE_MS);
  }

  private pushConsole(
    level: BrowserConsoleLevel,
    text: string,
    extra?: Omit<BrowserConsoleEntry, 'id' | 'level' | 'text' | 'timestamp'>,
    timestamp = Date.now(),
  ): BrowserConsoleEntry {
    const entry: BrowserConsoleEntry = {
      id: ++this.consoleSeq,
      level,
      text,
      timestamp,
      ...extra,
    };
    this.consoleLogs = [...this.consoleLogs.slice(-(MAX_CONSOLE_LOGS - 1)), entry];
    this.scheduleConsoleEmit();
    return entry;
  }
}
