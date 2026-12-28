/**
 * Agent-Native `halo` CLI 入口（F2 & F8）。
 *
 * - 通过本地回环控制面（`127.0.0.1` + Bearer Token）操控运行中的 Halo 宿主。
 *   （本机回环通信符合 AGENTS.md 代理规范豁免。）
 * - `halo serve` 直接在无 IDE / 无 Electron 环境下启动独立无头远程宿主与服务单元安装工具。
 * - 支持全局 `--json` 输出确定性机器可读 JSON，便于 AI Agent 在 bash 工具中稳定调用。
 */
import { realpathSync } from 'node:fs';
import { mkdir, writeFile as fsWriteFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RemoteScope } from '@harness-deck/shared';
import { runHeadlessServer, type HeadlessTunnelMode } from '../sidecar/headlessServer.ts';
import {
  defaultDiscoveryFilePath,
  readRuntimeDiscovery,
  type RuntimeDiscovery,
} from './controlPlaneServer.ts';
import {
  installLaunchdPlist,
  installSystemdUserUnit,
  renderLaunchdPlist,
  renderSystemdUserUnit,
  type ServiceTemplateOptions,
} from './serviceTemplates.ts';

export interface HeadlessServeCliOptions {
  readonly host: string;
  readonly port: number;
  readonly workspace: string;
  readonly configDir: string;
  readonly token?: string;
  readonly tunnel?: HeadlessTunnelMode;
  readonly relayUrl?: string;
  readonly relayToken?: string;
  readonly relayTunnelId?: string;
  readonly publicUrl?: string;
  readonly scope: RemoteScope;
  readonly json: boolean;
}

export interface HaloCliDeps {
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: () => string;
  readonly fetchImpl?: typeof fetch;
  readonly writeFile?: (filePath: string, data: Uint8Array) => Promise<void>;
  readonly readDiscovery?: (discoveryFile?: string) => Promise<RuntimeDiscovery | undefined>;
  readonly runServe?: (options: HeadlessServeCliOptions) => Promise<number>;
  readonly homeDir?: string;
  readonly cliPath?: string;
  readonly nodePath?: string;
}

interface GlobalFlags {
  readonly json: boolean;
  readonly url?: string;
  readonly token?: string;
  readonly discovery?: string;
  readonly help: boolean;
}

interface ParsedArgs {
  readonly globals: GlobalFlags;
  readonly positionals: readonly string[];
  readonly flags: Readonly<Record<string, string | boolean>>;
}

const VALUE_FLAGS = new Set([
  'url',
  'token',
  'discovery',
  'branch',
  'issue',
  'pr',
  'path',
  'backend',
  'prompt',
  'tab',
  'out',
  'host',
  'port',
  'workspace',
  'config-dir',
  'tunnel',
  'relay-url',
  'relay-token',
  'relay-tunnel-id',
  'public-url',
  'scope',
  'summary',
]);

function parseCliArgs(argv: readonly string[]): ParsedArgs {
  let json = false;
  let url: string | undefined;
  let token: string | undefined;
  let discovery: string | undefined;
  let help = false;
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const rawName = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inlineValue = eq >= 0 ? arg.slice(eq + 1) : undefined;

      if (rawName === 'url' || rawName === 'token' || rawName === 'discovery') {
        const value = inlineValue ?? argv[i + 1];
        if (value === undefined) {
          throw new Error(`Missing value for --${rawName}`);
        }
        if (inlineValue === undefined) i += 1;
        if (rawName === 'url') url = value;
        else if (rawName === 'token') token = value;
        else discovery = value;
        continue;
      }

      if (VALUE_FLAGS.has(rawName)) {
        const value = inlineValue ?? argv[i + 1];
        if (value === undefined) {
          throw new Error(`Missing value for --${rawName}`);
        }
        if (inlineValue === undefined) i += 1;
        flags[rawName] = value;
        continue;
      }

      if (inlineValue !== undefined) {
        flags[rawName] = inlineValue;
      } else {
        flags[rawName] = true;
      }
      continue;
    }
    positionals.push(arg);
  }

  return {
    globals: {
      json,
      ...(url ? { url } : {}),
      ...(token ? { token } : {}),
      ...(discovery ? { discovery } : {}),
      help,
    },
    positionals,
    flags,
  };
}

function strFlag(flags: Readonly<Record<string, string | boolean>>, name: string): string | undefined {
  const val = flags[name];
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function boolFlag(flags: Readonly<Record<string, string | boolean>>, name: string): boolean {
  const val = flags[name];
  return val === true || val === 'true' || val === '1';
}

function helpText(): string {
  return [
    'Usage: halo [global flags] <command> [options]',
    '',
    'Global flags:',
    '  --json                 Emit machine-readable JSON',
    '  --url <controlUrl>     Override control plane URL',
    '  --token <token>        Override control plane Bearer token',
    '  --discovery <file>     Path to runtime discovery JSON (default ~/.halo/runtime.json)',
    '  -h, --help             Show help',
    '',
    'Commands:',
    '  status',
    '  worktree list | create [--branch <name>] [--issue <num|url>] [--pr <num|url>] [--path <repo>] | remove <path> [--force]',
    '  session list | new [--backend <id>] [--path <dir>] [--prompt <text>] | send <sessionId|active> <message>',
    '  terminal list | send <terminalId|active> <command> [--no-newline]',
    '  browser status | open <url> [--tab <id>] [--chrome] | screenshot [--tab <id>] [--out <file.png>] [--chrome]',
    '  hook <post-commit|post-checkout|pre-push|post-merge> [--path <repo>] [--branch <name>] [--summary <text>]',
    '  serve [--host <addr>] [--port <num>] [--workspace <dir>] [--config-dir <dir>] [--token <tok>]',
    '        [--tunnel <none|quick|tailscale|relay>] [--relay-url <url>] [--relay-token <tok>]',
    '        [--relay-tunnel-id <id>] [--public-url <url>] [--scope <read-only|operate|owner>]',
    '  serve print-systemd | install-systemd | print-launchd | install-launchd',
  ].join('\n');
}

function emitOutput(data: unknown, json: boolean, stdout: (line: string) => void): void {
  if (json) {
    stdout(JSON.stringify(data));
    return;
  }
  if (typeof data === 'string') {
    stdout(data);
    return;
  }
  stdout(JSON.stringify(data, null, 2));
}

function emitError(error: string, json: boolean, stderr: (line: string) => void, status?: number): void {
  if (json) {
    stderr(JSON.stringify({ ok: false, error, ...(status !== undefined ? { status } : {}) }));
    return;
  }
  stderr(`Error: ${error}`);
}

async function resolveConnection(
  globals: GlobalFlags,
  deps: HaloCliDeps,
): Promise<{ readonly url: string; readonly token: string }> {
  const env = deps.env ?? process.env;
  const discoveryFile = globals.discovery ?? env.HALO_DISCOVERY_FILE ?? defaultDiscoveryFilePath(deps.homeDir);
  const directUrl = globals.url ?? env.HALO_CONTROL_URL;
  const directToken = globals.token ?? env.HALO_CONTROL_TOKEN;

  if (directUrl && directToken) {
    return { url: directUrl.replace(/\/+$/u, ''), token: directToken };
  }

  const readDiscovery = deps.readDiscovery ?? readRuntimeDiscovery;
  const disc = await readDiscovery(discoveryFile);
  const url = (directUrl ?? disc?.url)?.replace(/\/+$/u, '');
  const token = directToken ?? disc?.token;
  if (!url || !token) {
    throw new Error(`No running Halo control plane found (checked ${discoveryFile}). Pass --url and --token or start Halo.`);
  }
  return { url, token };
}

async function callControlPlane(
  conn: { readonly url: string; readonly token: string },
  method: string,
  path: string,
  body: unknown,
  fetchImpl: typeof fetch,
): Promise<{ readonly status: number; readonly ok: boolean; readonly data?: unknown; readonly error?: string }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${conn.token}`,
    Accept: 'application/json',
  };
  let serialized: string | undefined;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    serialized = JSON.stringify(body);
  }
  // 本机回环 127.0.0.1 控制面请求，不受外部代理约束（AGENTS.md 豁免）
  const res = await fetchImpl(`${conn.url}${path}`, {
    method,
    headers,
    ...(serialized !== undefined ? { body: serialized } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> | undefined;
  try {
    const raw = JSON.parse(text) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    // non-JSON fallback
  }
  if (!res.ok || parsed?.ok === false) {
    const errMsg =
      typeof parsed?.error === 'string' && parsed.error.length > 0
        ? parsed.error
        : text.trim() || `HTTP ${res.status}`;
    return { status: res.status, ok: false, error: errMsg };
  }
  return {
    status: res.status,
    ok: true,
    data: parsed && 'data' in parsed ? parsed.data : parsed ?? text,
  };
}

function defaultCliPath(): string {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return process.argv[1] ? resolve(process.argv[1]) : 'halo-cli.mjs';
  }
}

function buildServeOptions(parsed: ParsedArgs, deps: HaloCliDeps): HeadlessServeCliOptions {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? (() => process.cwd());
  const home = deps.homeDir ?? homedir();

  const host = strFlag(parsed.flags, 'host') ?? '127.0.0.1';
  const rawPort = strFlag(parsed.flags, 'port');
  const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : 4127;
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    throw new Error(`Invalid port: ${rawPort}`);
  }
  const workspace = resolve(strFlag(parsed.flags, 'workspace') ?? cwd());
  const configDir = resolve(strFlag(parsed.flags, 'config-dir') ?? join(home, '.halo', 'server'));
  const token = strFlag(parsed.flags, 'token') ?? parsed.globals.token ?? env.HALO_SERVER_TOKEN;

  const rawTunnel = strFlag(parsed.flags, 'tunnel');
  let tunnel: HeadlessTunnelMode | undefined;
  if (rawTunnel) {
    if (rawTunnel !== 'none' && rawTunnel !== 'quick' && rawTunnel !== 'tailscale' && rawTunnel !== 'relay') {
      throw new Error(`Invalid --tunnel mode: ${rawTunnel}`);
    }
    tunnel = rawTunnel;
  }

  const rawScope = strFlag(parsed.flags, 'scope') ?? 'owner';
  if (rawScope !== 'read-only' && rawScope !== 'operate' && rawScope !== 'owner') {
    throw new Error(`Invalid --scope value: ${rawScope}`);
  }

  const relayUrl = strFlag(parsed.flags, 'relay-url');
  const relayToken = strFlag(parsed.flags, 'relay-token') ?? env.HALO_RELAY_TOKEN;
  const relayTunnelId = strFlag(parsed.flags, 'relay-tunnel-id');
  const publicUrl = strFlag(parsed.flags, 'public-url');

  return {
    host,
    port: parsedPort,
    workspace,
    configDir,
    ...(token ? { token } : {}),
    ...(tunnel ? { tunnel } : {}),
    ...(relayUrl ? { relayUrl } : {}),
    ...(relayToken ? { relayToken } : {}),
    ...(relayTunnelId ? { relayTunnelId } : {}),
    ...(publicUrl ? { publicUrl } : {}),
    scope: rawScope,
    json: parsed.globals.json,
  };
}

function toServiceTemplateOptions(serveOpts: HeadlessServeCliOptions, deps: HaloCliDeps): ServiceTemplateOptions {
  return {
    nodePath: deps.nodePath ?? process.execPath,
    cliPath: deps.cliPath ?? defaultCliPath(),
    workspace: serveOpts.workspace,
    host: serveOpts.host,
    port: serveOpts.port,
    configDir: serveOpts.configDir,
    ...(serveOpts.tunnel ? { tunnel: serveOpts.tunnel } : {}),
    ...(serveOpts.relayUrl ? { relayUrl: serveOpts.relayUrl } : {}),
    ...(serveOpts.relayToken ? { relayToken: serveOpts.relayToken } : {}),
    ...(serveOpts.relayTunnelId ? { relayTunnelId: serveOpts.relayTunnelId } : {}),
    ...(serveOpts.publicUrl ? { publicUrl: serveOpts.publicUrl } : {}),
    scope: serveOpts.scope,
  };
}

async function handleServeCommand(
  parsed: ParsedArgs,
  deps: HaloCliDeps,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
): Promise<number> {
  const sub = parsed.positionals[1];
  const serveOpts = buildServeOptions(parsed, deps);

  if (sub === 'print-systemd') {
    stdout(renderSystemdUserUnit(toServiceTemplateOptions(serveOpts, deps)));
    return 0;
  }
  if (sub === 'print-launchd') {
    stdout(renderLaunchdPlist(toServiceTemplateOptions(serveOpts, deps)));
    return 0;
  }
  if (sub === 'install-systemd') {
    const result = await installSystemdUserUnit(toServiceTemplateOptions(serveOpts, deps), {
      ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
    });
    emitOutput(result, parsed.globals.json, stdout);
    return result.ok ? 0 : 1;
  }
  if (sub === 'install-launchd') {
    const result = await installLaunchdPlist(toServiceTemplateOptions(serveOpts, deps), {
      ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
    });
    emitOutput(result, parsed.globals.json, stdout);
    return result.ok ? 0 : 1;
  }
  if (sub) {
    emitError(`Unknown serve subcommand: ${sub}`, parsed.globals.json, stderr);
    return 1;
  }

  if (deps.runServe) {
    return deps.runServe(serveOpts);
  }

  const handle = await runHeadlessServer({
    configRoot: serveOpts.configDir,
    projectPath: serveOpts.workspace,
    bindHost: serveOpts.host,
    port: serveOpts.port,
    scope: serveOpts.scope,
    ...(serveOpts.token ? { token: serveOpts.token } : {}),
    ...(serveOpts.tunnel ? { tunnel: serveOpts.tunnel } : {}),
    ...(serveOpts.relayUrl ? { relayUrl: serveOpts.relayUrl } : {}),
    ...(serveOpts.relayToken ? { relayToken: serveOpts.relayToken } : {}),
    ...(serveOpts.relayTunnelId ? { relayTunnelId: serveOpts.relayTunnelId } : {}),
    ...(serveOpts.publicUrl ? { publicUrl: serveOpts.publicUrl } : {}),
    json: serveOpts.json,
    log: (line) => stdout(line),
  });
  if (!handle) {
    emitError('Another headless server is already running for this config directory.', serveOpts.json, stderr);
    return 1;
  }

  await new Promise<void>((resolveStop) => {
    const shutdown = (): void => {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      void handle.stop().finally(resolveStop);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
  return 0;
}

function decodeBase64Image(raw: unknown): Uint8Array | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  const commaIdx = raw.indexOf(',');
  const base64 = raw.startsWith('data:') && commaIdx >= 0 ? raw.slice(commaIdx + 1) : raw;
  try {
    return Buffer.from(base64, 'base64');
  } catch {
    return undefined;
  }
}

export async function runHaloCli(argv: readonly string[], deps: HaloCliDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  let parsed: ParsedArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitError(msg, argv.includes('--json'), stderr);
    return 1;
  }

  if (parsed.globals.help || parsed.positionals.length === 0) {
    stdout(helpText());
    return parsed.globals.help ? 0 : 1;
  }

  const [cmd, sub, ...rest] = parsed.positionals;

  try {
    if (cmd === 'serve') {
      return await handleServeCommand(parsed, deps, stdout, stderr);
    }

    const conn = await resolveConnection(parsed.globals, deps);

    const requestAndEmit = async (
      method: string,
      path: string,
      body?: unknown,
    ): Promise<{ readonly ok: boolean; readonly data?: unknown }> => {
      const res = await callControlPlane(conn, method, path, body, fetchImpl);
      if (!res.ok) {
        emitError(res.error ?? 'Request failed', parsed.globals.json, stderr, res.status);
        return { ok: false };
      }
      return { ok: true, data: res.data };
    };

    if (cmd === 'status') {
      const res = await requestAndEmit('GET', '/v1/status');
      if (!res.ok) return 1;
      emitOutput(parsed.globals.json ? { ok: true, data: res.data } : res.data, parsed.globals.json, stdout);
      return 0;
    }

    if (cmd === 'worktree') {
      if (sub === 'list') {
        const res = await requestAndEmit('GET', '/v1/worktrees');
        if (!res.ok) return 1;
        emitOutput(parsed.globals.json ? { ok: true, data: res.data } : res.data, parsed.globals.json, stdout);
        return 0;
      }
      if (sub === 'create') {
        const branch = strFlag(parsed.flags, 'branch');
        const issue = strFlag(parsed.flags, 'issue');
        const pr = strFlag(parsed.flags, 'pr');
        const path = strFlag(parsed.flags, 'path');
        const res = await requestAndEmit('POST', '/v1/worktrees', {
          ...(branch ? { branch } : {}),
          ...(issue ? { issue } : {}),
          ...(pr ? { pr } : {}),
          ...(path ? { path } : {}),
        });
        if (!res.ok) return 1;
        emitOutput(parsed.globals.json ? { ok: true, data: res.data } : res.data, parsed.globals.json, stdout);
        return 0;
      }
      if (sub === 'remove') {
        const targetPath = rest[0] ?? strFlag(parsed.flags, 'path');
        if (!targetPath) {
          emitError('Usage: halo worktree remove <path> [--force]', parsed.globals.json, stderr);
          return 1;
        }
        const force = boolFlag(parsed.flags, 'force');
        const res = await requestAndEmit('DELETE', '/v1/worktrees', {
          path: targetPath,
          ...(force ? { force: true } : {}),
        });
        if (!res.ok) return 1;
        emitOutput(parsed.globals.json ? { ok: true, data: res.data } : res.data, parsed.globals.json, stdout);
        return 0;
      }
      emitError(`Unknown worktree subcommand: ${sub ?? '(missing)'}`, parsed.globals.json, stderr);
      return 1;
    }

    if (cmd === 'session') {
      if (sub === 'list') {
        const res = await requestAndEmit('GET', '/v1/sessions');
        if (!res.ok) return 1;
        emitOutput(parsed.globals.json ? { ok: true, data: res.data } : res.data, parsed.globals.json, stdout);
        return 0;
      }
      if (sub === 'new') {
        const backendId = strFlag(parsed.flags, 'backend');
        const projectPath = strFlag(parsed.flags, 'path');
        const prompt = strFlag(parsed.flags, 'prompt');
        const res = await requestAndEmit('POST', '/v1/sessions', {
          ...(backendId ? { backendId } : {}),
          ...(projectPath ? { projectPath } : {}),
          ...(prompt ? { prompt } : {}),
        });
        if (!res.ok) return 1;
        emitOutput(parsed.globals.json ? { ok: true, data: res.data } : res.data, parsed.globals.json, stdout);
        return 0;
      }
      if (sub === 'send') {
        const sessionId = rest[0];
        const text = rest.slice(1).join(' ');
        if (!sessionId || !text) {
          emitError('Usage: halo session send <sessionId|active> <message>', parsed.globals.json, stderr);
          return 1;
        }
        const res = await requestAndEmit('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/send`, { text });
        if (!res.ok) return 1;
        emitOutput(parsed.globals.json ? { ok: true, data: res.data } : res.data, parsed.globals.json, stdout);
        return 0;
      }
      emitError(`Unknown session subcommand: ${sub ?? '(missing)'}`, parsed.globals.json, stderr);
      return 1;
    }

    if (cmd === 'terminal') {
      if (sub === 'list') {
        const res = await requestAndEmit('GET', '/v1/terminals');
        if (!res.ok) return 1;
        emitOutput(parsed.globals.json ? { ok: true, data: res.data } : res.data, parsed.globals.json, stdout);
        return 0;
      }
      if (sub === 'send') {
        const terminalId = rest[0];
        const data = rest.slice(1).join(' ');
        if (!terminalId || !data) {
          emitError('Usage: halo terminal send <terminalId|active> <command> [--no-newline]', parsed.globals.json, stderr);
          return 1;
        }
        const appendNewline = !boolFlag(parsed.flags, 'no-newline');
        const res = await requestAndEmit('POST', `/v1/terminals/${encodeURIComponent(terminalId)}/send`, {
          data,
          appendNewline,
        });
        if (!res.ok) return 1;
        emitOutput(parsed.globals.json ? { ok: true, data: res.data } : res.data, parsed.globals.json, stdout);
        return 0;
      }
      emitError(`Unknown terminal subcommand: ${sub ?? '(missing)'}`, parsed.globals.json, stderr);
      return 1;
    }

    if (cmd === 'hook') {
      const hookEvent = sub;
      if (
        hookEvent !== 'post-commit' &&
        hookEvent !== 'post-checkout' &&
        hookEvent !== 'pre-push' &&
        hookEvent !== 'post-merge'
      ) {
        emitError(
          'Usage: halo hook <post-commit|post-checkout|pre-push|post-merge> [--path <repo>] [--branch <name>] [--summary <text>]',
          parsed.globals.json,
          stderr,
        );
        return 1;
      }
      const repoPath = strFlag(parsed.flags, 'path') ?? process.cwd();
      const branch = strFlag(parsed.flags, 'branch');
      const summary = strFlag(parsed.flags, 'summary');
      const res = await requestAndEmit('POST', '/v1/hooks/git', {
        hookEvent,
        repoPath: resolve(repoPath),
        ...(branch ? { branch } : {}),
        ...(summary ? { summary } : {}),
      });
      if (!res.ok) return 1;
      emitOutput(parsed.globals.json ? { ok: true, data: res.data } : res.data, parsed.globals.json, stdout);
      return 0;
    }

    if (cmd === 'browser') {
      if (sub === 'status') {
        const res = await requestAndEmit('GET', '/v1/status');
        if (!res.ok) return 1;
        const statusObj =
          res.data && typeof res.data === 'object' && !Array.isArray(res.data)
            ? (res.data as Record<string, unknown>)
            : undefined;
        const chromeRelay = statusObj?.chromeRelay;
        if (parsed.globals.json) {
          emitOutput({ ok: true, data: res.data }, true, stdout);
        } else if (chromeRelay && typeof chromeRelay === 'object') {
          const relay = chromeRelay as Record<string, unknown>;
          const summary = [
            `Chrome Relay: ${relay.connected ? 'connected' : relay.running ? 'running (disconnected)' : 'stopped'}`,
            ...(relay.port !== undefined ? [`Port: ${String(relay.port)}`] : []),
            ...(relay.groupCount !== undefined ? [`Groups: ${String(relay.groupCount)}`] : []),
          ].join('\n');
          emitOutput(summary, false, stdout);
        } else {
          emitOutput('Chrome Relay: unavailable', false, stdout);
        }
        return 0;
      }
      if (sub === 'open') {
        const targetUrl = rest[0];
        if (!targetUrl) {
          emitError('Usage: halo browser open <url> [--tab <id>] [--chrome]', parsed.globals.json, stderr);
          return 1;
        }
        const tabId = strFlag(parsed.flags, 'tab');
        const chrome = boolFlag(parsed.flags, 'chrome');
        const res = await requestAndEmit('POST', '/v1/browser/open', {
          url: targetUrl,
          ...(tabId ? { tabId } : {}),
          ...(chrome ? { target: 'chrome' } : {}),
        });
        if (!res.ok) return 1;
        emitOutput(parsed.globals.json ? { ok: true, data: res.data } : res.data, parsed.globals.json, stdout);
        return 0;
      }
      if (sub === 'screenshot') {
        const tabId = strFlag(parsed.flags, 'tab');
        const out = strFlag(parsed.flags, 'out');
        const chrome = boolFlag(parsed.flags, 'chrome');
        const res = await requestAndEmit('POST', '/v1/browser/screenshot', {
          ...(tabId ? { tabId } : {}),
          ...(out ? { outputPath: resolve(out) } : {}),
          ...(chrome ? { target: 'chrome' } : {}),
        });
        if (!res.ok) return 1;
        if (out && res.data && typeof res.data === 'object') {
          const payload = res.data as Record<string, unknown>;
          const bytes = decodeBase64Image(payload.base64 ?? payload.dataBase64 ?? payload.dataUrl);
          if (bytes && !payload.written) {
            const absOut = resolve(out);
            const writeImpl =
              deps.writeFile ??
              (async (fp: string, data: Uint8Array) => {
                await mkdir(dirname(fp), { recursive: true });
                await fsWriteFile(fp, data);
              });
            await writeImpl(absOut, bytes);
          }
        }
        emitOutput(parsed.globals.json ? { ok: true, data: res.data } : res.data, parsed.globals.json, stdout);
        return 0;
      }
      emitError(`Unknown browser subcommand: ${sub ?? '(missing)'}`, parsed.globals.json, stderr);
      return 1;
    }

    emitError(`Unknown command: ${cmd}`, parsed.globals.json, stderr);
    return 1;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitError(msg, parsed.globals.json, stderr);
    return 1;
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const selfPath = fileURLToPath(import.meta.url);
    return realpathSync(resolve(entry)) === realpathSync(resolve(selfPath));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  void runHaloCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
