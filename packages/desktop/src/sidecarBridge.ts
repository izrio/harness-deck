/**
 * 独立桌面端内置 Sidecar stdio JSON-RPC 2.0 桥接器：
 * - 直接以默认 stdio 模式拉起随安装包打包的 `sidecar.cjs`，彻底免去 HTTP 端口与一次性配对流程；
 * - 将 Webview 消息经由 Electron IPC 零拷贝透传给 `HarnessHostRuntime`；
 * - 把文件/文件夹选择器、项目原地切换、系统加密凭据（Windows DPAPI / macOS Keychain）、剪贴板与本地文件搜索直接接到原生桌面能力。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';

export interface DesktopSecretCrypto {
  readonly isEncryptionAvailable: () => boolean;
  readonly encryptString: (plainText: string) => Buffer;
  readonly decryptString: (encrypted: Buffer) => string;
}

interface StoredSecretRecord {
  readonly enc: boolean;
  readonly value: string;
}

/** 桌面端凭据存储：优先通过 Electron safeStorage（Win DPAPI / macOS Keychain）硬件加密落盘。 */
export class DesktopSecretStore {
  private loadPromise?: Promise<void>;
  private warnedFallback = false;
  private cache = new Map<string, StoredSecretRecord>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly crypto?: DesktopSecretCrypto,
  ) {}

  private ensureLoaded(): Promise<void> {
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromDisk();
    }
    return this.loadPromise;
  }

  private async loadFromDisk(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (v && typeof v === 'object') {
            const rec = v as { enc?: unknown; value?: unknown };
            if (typeof rec.value === 'string') {
              this.cache.set(k, { enc: rec.enc === true, value: rec.value });
            }
          }
        }
      }
    } catch {
      // 首次启动文件不存在时静默忽略
    }
  }

  private isEncryptionAvailable(): boolean {
    const available = this.crypto?.isEncryptionAvailable() ?? false;
    if (!available && !this.warnedFallback) {
      this.warnedFallback = true;
      console.warn(
        '[Halo Desktop] Electron safeStorage encryption is unavailable; desktop secrets fall back to plaintext storage.',
      );
    }
    return available;
  }

  private persist(): Promise<void> {
    const obj: Record<string, StoredSecretRecord> = {};
    for (const [k, v] of this.cache) obj[k] = v;
    const serialized = `${JSON.stringify(obj, null, 2)}\n`;
    const next = this.writeChain.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmpPath = `${this.filePath}.${process.pid}.tmp`;
      await writeFile(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
      try {
        await rename(tmpPath, this.filePath);
        await chmod(this.filePath, 0o600);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => undefined);
        throw error;
      }
    });
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  async get(key: string): Promise<string | undefined> {
    await this.ensureLoaded();
    const rec = this.cache.get(key);
    if (!rec) return undefined;
    if (!rec.enc) return rec.value;
    const crypto = this.crypto;
    if (!this.isEncryptionAvailable() || !crypto) return undefined;
    try {
      return crypto.decryptString(Buffer.from(rec.value, 'base64'));
    } catch {
      return undefined;
    }
  }

  async store(key: string, value: string): Promise<void> {
    await this.ensureLoaded();
    const crypto = this.crypto;
    if (this.isEncryptionAvailable() && crypto) {
      const encrypted = crypto.encryptString(value).toString('base64');
      this.cache.set(key, { enc: true, value: encrypted });
    } else {
      this.cache.set(key, { enc: false, value });
    }
    await this.persist();
  }

  async delete(key: string): Promise<void> {
    await this.ensureLoaded();
    if (!this.cache.delete(key)) return;
    await this.persist();
  }
}

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'coverage',
  'target',
  '__pycache__',
  '.venv',
  'venv',
]);

export interface LocalFileCandidate {
  readonly path: string;
  readonly relativePath: string;
}

const MAX_STDOUT_BUF_BYTES = 64 * 1024 * 1024;
const MAX_STDIN_QUEUE_BYTES = 32 * 1024 * 1024;
const FILE_SEARCH_CONCURRENCY = 8;

/** 轻量本地工作区文件模糊搜索，供独立桌面端 `@` 文件引用秒出候选。 */
export async function searchLocalProjectFiles(
  rootDir: string,
  query: string,
  maxResults = 50,
  signal?: AbortSignal,
): Promise<LocalFileCandidate[]> {
  const needle = query.trim().toLowerCase();
  const results: LocalFileCandidate[] = [];
  const queue: string[] = [rootDir];
  let head = 0;
  let visitedDirs = 0;
  const maxDirs = 400;

  const worker = async (): Promise<void> => {
    while (!signal?.aborted && results.length < maxResults && visitedDirs < maxDirs && head < queue.length) {
      const dir = queue[head++]!;
      visitedDirs += 1;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      if (signal?.aborted || results.length >= maxResults) return;
      for (const entry of entries) {
        if (signal?.aborted || results.length >= maxResults) break;
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
            queue.push(fullPath);
          }
          continue;
        }
        if (!entry.isFile()) continue;
        const rel = relative(rootDir, fullPath).replace(/\\/gu, '/');
        if (!needle || rel.toLowerCase().includes(needle)) {
          results.push({ path: fullPath, relativePath: rel });
        }
      }
    }
  };

  while (!signal?.aborted && results.length < maxResults && visitedDirs < maxDirs && head < queue.length) {
    const waveSize = Math.min(FILE_SEARCH_CONCURRENCY, queue.length - head);
    await Promise.all(Array.from({ length: waveSize }, () => worker()));
  }
  return results;
}

export interface DesktopSidecarCallbacks {
  readonly onHostMessage: (message: unknown) => void;
  readonly onFocusWindow: () => void;
  readonly onOpenExternal: (url: string) => Promise<boolean>;
  readonly onOpenLocalFolder?: (folderPath: string) => Promise<boolean>;
  readonly onWriteClipboard: (text: string) => void;
  readonly onPickOpenDialog: (options: Record<string, unknown>) => Promise<readonly string[]>;
  readonly onConfirm: (message: string, detail: string, action: string) => Promise<boolean>;
  readonly onShowMessage: (
    level: 'info' | 'warning' | 'error',
    message: string,
    actions: readonly string[],
  ) => Promise<string | undefined>;
  readonly onOpenProjectWindow: (projectPath: string) => Promise<void>;
  readonly onSetKeepAwake?: (active: boolean) => void;
  readonly onRunInTerminal?: (options: {
    readonly name: string;
    readonly cwd: string;
    readonly commands: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
  }) => Promise<void>;
  readonly onLog?: (channel: string, line: string) => void;
}

function escapePosixSingleQuote(value: string): string {
  return `'${value.replace(/[\0\r\n]/gu, '').replace(/'/gu, `'\\''`)}'`;
}

function escapePowerShellSingleQuote(value: string): string {
  return `'${value.replace(/[\0\r\n]/gu, '').replace(/['\u2018\u2019\u201A\u201B]/gu, "''")}'`;
}

function sanitizeTerminalTitle(value: string): string {
  return value.replace(/[\r\n\0]+/gu, ' ').trim() || 'Halo';
}

function sanitizeTerminalPath(value: string): string {
  return value.replace(/[\r\n\0]+/gu, '').trim();
}

export interface BuiltTerminalScript {
  readonly fileName: string;
  readonly content: string;
  readonly mode: number;
}

/** 生成跨平台终端启动脚本（Windows 为 PowerShell `.ps1`，Unix 为 POSIX `run.sh`），并在退出或移交交互 shell 前清理临时目录。 */
export function buildTerminalScript(options: {
  readonly platform: NodeJS.Platform;
  readonly scriptDir: string;
  readonly name: string;
  readonly cwd: string;
  readonly commands: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}): BuiltTerminalScript {
  const title = sanitizeTerminalTitle(options.name);
  const cwd = sanitizeTerminalPath(options.cwd);
  const safeEnvEntries = Object.entries(options.env ?? {}).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(k));

  if (options.platform === 'win32') {
    const lines = [
      "$ErrorActionPreference = 'Continue'",
      '$__haloScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path',
      'try {',
      '  if ($MyInvocation.MyCommand.Path -and (Test-Path -LiteralPath $MyInvocation.MyCommand.Path)) {',
      '    Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue',
      '  }',
      `  Set-Location -LiteralPath ${escapePowerShellSingleQuote(cwd)}`,
      `  $Host.UI.RawUI.WindowTitle = ${escapePowerShellSingleQuote(title)}`,
    ];
    for (const [k, v] of safeEnvEntries) {
      lines.push(`  $env:${k} = ${escapePowerShellSingleQuote(v)}`);
    }
    for (const cmd of options.commands) lines.push(`  ${cmd}`);
    lines.push(
      '} finally {',
      '  if ($__haloScriptDir -and (Test-Path -LiteralPath $__haloScriptDir)) {',
      '    Remove-Item -LiteralPath $__haloScriptDir -Recurse -Force -ErrorAction SilentlyContinue',
      '  }',
      '}',
    );
    return {
      fileName: 'run.ps1',
      content: `${lines.join('\r\n')}\r\n`,
      mode: 0o600,
    };
  }

  const lines = [
    '#!/bin/sh',
    `__HALO_SCRIPT_DIR=${escapePosixSingleQuote(options.scriptDir)}`,
    `trap 'rm -rf "$__HALO_SCRIPT_DIR"' EXIT INT TERM`,
    `cd ${escapePosixSingleQuote(cwd)} || exit 1`,
  ];
  for (const [k, v] of safeEnvEntries) {
    lines.push(`export ${k}=${escapePosixSingleQuote(v)}`);
  }
  for (const cmd of options.commands) lines.push(cmd);
  lines.push('rm -rf "$__HALO_SCRIPT_DIR"', 'trap - EXIT INT TERM', 'exec "${SHELL:-/bin/sh}"');
  return {
    fileName: 'run.sh',
    content: `${lines.join('\n')}\n`,
    mode: 0o700,
  };
}

function spawnDetachedCheck(command: string, args: readonly string[], cwd: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const child = spawn(command, [...args], {
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    }, 120);
    timer.unref?.();
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`Terminal exited immediately with code ${String(code ?? 'unknown')}`));
    });
  });
}

export interface LaunchSystemTerminalDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly spawnCheck?: (command: string, args: readonly string[], cwd: string) => Promise<void>;
  readonly tmpRoot?: string;
}

export async function launchSystemTerminal(
  options: {
    readonly name: string;
    readonly cwd: string;
    readonly commands: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
  },
  deps?: LaunchSystemTerminalDeps,
): Promise<void> {
  if (options.commands.length === 0) {
    throw new Error('No terminal commands provided');
  }
  const platform = deps?.platform ?? process.platform;
  const hostEnv = deps?.env ?? process.env;
  const spawnCheck = deps?.spawnCheck ?? spawnDetachedCheck;
  const cwd = sanitizeTerminalPath(options.cwd) || process.cwd();
  const title = sanitizeTerminalTitle(options.name);
  const scriptDir = join(deps?.tmpRoot ?? tmpdir(), `halo-term-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(scriptDir, { recursive: true, mode: 0o700 });

  try {
    const built = buildTerminalScript({
      platform,
      scriptDir,
      name: title,
      cwd,
      commands: options.commands,
      ...(options.env ? { env: options.env } : {}),
    });
    const scriptPath = join(scriptDir, built.fileName);
    await writeFile(scriptPath, built.content, { encoding: 'utf8', mode: built.mode });

    if (platform === 'win32') {
      await spawnCheck('powershell.exe', ['-NoExit', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], cwd);
      return;
    }

    if (platform === 'darwin') {
      await spawnCheck('open', ['-a', 'Terminal', scriptPath], cwd);
      return;
    }

    if (!hostEnv.DISPLAY?.trim() && !hostEnv.WAYLAND_DISPLAY?.trim()) {
      throw new Error('No graphical terminal available in headless environment; copy and run the command manually.');
    }

    const candidates: readonly (readonly [string, readonly string[]])[] = [
      ['x-terminal-emulator', ['-e', scriptPath]],
      ['gnome-terminal', ['--title', title, '--', 'sh', scriptPath]],
      ['konsole', ['-e', scriptPath]],
      ['xfce4-terminal', ['--title', title, '-x', scriptPath]],
      ['xterm', ['-T', title, '-e', scriptPath]],
    ];
    let lastErr: unknown;
    for (const [bin, args] of candidates) {
      try {
        await spawnCheck(bin, args, cwd);
        return;
      } catch (err) {
        lastErr = err;
      }
    }
    throw new Error(
      `Could not launch a system terminal (${lastErr instanceof Error ? lastErr.message : String(lastErr ?? 'none found')}); copy and run the command manually.`,
    );
  } catch (error) {
    await rm(scriptDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

export class DesktopSidecarBridge {
  private proc: ChildProcess | null = null;
  private nextId = 1;
  private stdoutBuf = '';
  private stdinQueue: string[] = [];
  private stdinQueueHead = 0;
  private stdinQueueBytes = 0;
  private stdinDrainBound = false;
  private searchAbort?: AbortController;
  private currentProjectPath: string;
  private readonly pending = new Map<number, PendingRpc>();
  private disposed = false;

  constructor(
    private readonly options: {
      readonly sidecarEntry: string;
      readonly webviewDistRoot: string;
      readonly configRoot: string;
      readonly initialProjectPath: string;
      readonly ideLanguage: string;
      readonly appVersion: string;
      readonly secrets: DesktopSecretStore;
      readonly callbacks: DesktopSidecarCallbacks;
    },
  ) {
    this.currentProjectPath = options.initialProjectPath;
  }

  get projectPath(): string {
    return this.currentProjectPath;
  }

  async start(): Promise<void> {
    const child = spawn(process.execPath, [this.options.sidecarEntry], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        HARNESS_DECK_WEBVIEW_DIST: this.options.webviewDistRoot,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = child;

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      const prevLen = this.stdoutBuf.length;
      this.stdoutBuf += chunk;
      if (this.stdoutBuf.length > MAX_STDOUT_BUF_BYTES) {
        this.options.callbacks.onLog?.(
          'sidecar:stdout',
          `Dropped oversized sidecar stdout buffer (${this.stdoutBuf.length} bytes)`,
        );
        this.stdoutBuf = '';
        return;
      }
      let start = 0;
      let searchFrom = prevLen;
      while (true) {
        const idx = this.stdoutBuf.indexOf('\n', searchFrom);
        if (idx < 0) break;
        const line = this.stdoutBuf.slice(start, idx).trim();
        start = idx + 1;
        searchFrom = start;
        if (line) this.handleLine(line);
      }
      if (start > 0) {
        this.stdoutBuf = start === this.stdoutBuf.length ? '' : this.stdoutBuf.slice(start);
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      const text = chunk.trim();
      if (text) this.options.callbacks.onLog?.('sidecar:stderr', text);
    });

    child.once('exit', (code) => {
      this.options.callbacks.onSetKeepAwake?.(false);
      this.rejectAllPending(new Error(`Sidecar exited with code ${String(code ?? 0)}`));
      if (this.proc === child) this.proc = null;
    });

    await this.request('sidecar/init', {
      projectPath: this.currentProjectPath,
      workspaceFolders: [
        {
          name: basename(this.currentProjectPath) || this.currentProjectPath,
          path: this.currentProjectPath,
        },
      ],
      ideLanguage: this.options.ideLanguage,
      workspaceTrusted: true,
      windowFocused: true,
      extensionVersion: this.options.appVersion,
      configRoot: this.options.configRoot,
    });
  }

  sendWebviewMessage(message: unknown): void {
    this.notify('sidecar/webviewMessage', { message });
  }

  setWebviewVisible(visible: boolean): void {
    this.notify('sidecar/webviewVisibility', { visible });
  }

  setWindowFocused(focused: boolean): void {
    this.notify('sidecar/editorStateChanged', { windowFocused: focused });
  }

  switchProjectFolder(nextPath: string): void {
    const clean = nextPath.trim();
    if (!clean) return;
    this.currentProjectPath = clean;
    this.notify('sidecar/editorStateChanged', {
      workspaceFolders: [{ name: basename(clean) || clean, path: clean }],
    });
  }

  async shutdown(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.searchAbort?.abort();
    this.searchAbort = undefined;
    this.stdinQueue = [];
    this.stdinQueueHead = 0;
    this.stdinQueueBytes = 0;
    this.options.callbacks.onSetKeepAwake?.(false);
    const proc = this.proc;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try {
        await this.request('sidecar/shutdown', {}, 3_000);
      } catch {
        // 超时或管道已断，兜底强制终止
      }
      if (proc.exitCode === null && proc.signalCode === null) {
        const exited = new Promise<void>((resolve) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const onExit = () => {
            if (timer) clearTimeout(timer);
            resolve();
          };
          timer = setTimeout(() => {
            proc.off('exit', onExit);
            resolve();
          }, 1_500);
          timer.unref?.();
          proc.once('exit', onExit);
        });
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        await exited;
        if (proc.exitCode === null && proc.signalCode === null) {
          if (process.platform === 'win32' && typeof proc.pid === 'number') {
            try {
              const killer = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
                stdio: 'ignore',
                windowsHide: true,
              });
              killer.unref();
            } catch {
              // ignore
            }
          }
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }
    }
    this.proc = null;
    this.rejectAllPending(new Error('Sidecar shutdown'));
  }

  private flushStdinQueue(): void {
    const stdin = this.proc?.stdin;
    if (!stdin || stdin.destroyed) {
      this.stdinQueue = [];
      this.stdinQueueHead = 0;
      this.stdinQueueBytes = 0;
      this.stdinDrainBound = false;
      return;
    }
    this.stdinDrainBound = false;
    while (this.stdinQueueHead < this.stdinQueue.length) {
      const line = this.stdinQueue[this.stdinQueueHead]!;
      this.stdinQueueHead += 1;
      this.stdinQueueBytes -= line.length;
      try {
        const ok = stdin.write(line);
        if (!ok) {
          this.stdinDrainBound = true;
          stdin.once('drain', () => this.flushStdinQueue());
          break;
        }
      } catch {
        this.stdinQueue = [];
        this.stdinQueueHead = 0;
        this.stdinQueueBytes = 0;
        return;
      }
    }
    if (this.stdinQueueHead === this.stdinQueue.length) {
      this.stdinQueue = [];
      this.stdinQueueHead = 0;
      this.stdinQueueBytes = 0;
    } else if (this.stdinQueueHead > 64 && this.stdinQueueHead * 2 >= this.stdinQueue.length) {
      this.stdinQueue = this.stdinQueue.slice(this.stdinQueueHead);
      this.stdinQueueHead = 0;
    }
  }

  private writeRaw(payload: Record<string, unknown>): void {
    const stdin = this.proc?.stdin;
    if (!stdin || stdin.destroyed) return;
    const line = `${JSON.stringify(payload)}\n`;
    if (this.stdinDrainBound || this.stdinQueueHead < this.stdinQueue.length) {
      if (this.stdinQueueBytes + line.length > MAX_STDIN_QUEUE_BYTES) {
        this.options.callbacks.onLog?.(
          'sidecar:stdin',
          `Dropped sidecar message due to stdin backpressure (${this.stdinQueueBytes} bytes queued)`,
        );
        return;
      }
      this.stdinQueue.push(line);
      this.stdinQueueBytes += line.length;
      return;
    }
    try {
      const ok = stdin.write(line);
      if (!ok) {
        this.stdinDrainBound = true;
        stdin.once('drain', () => this.flushStdinQueue());
      }
    } catch {
      // ignore write error during shutdown
    }
  }

  private notify(method: string, params: unknown): void {
    this.writeRaw({ jsonrpc: '2.0', method, params });
  }

  private request<T = unknown>(method: string, params: unknown, timeoutMs = 20_000): Promise<T> {
    if (!this.proc || this.proc.killed) {
      return Promise.reject(new Error(`Sidecar not running for ${method}`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`Sidecar RPC timeout: ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
        timer,
      });
      this.writeRaw({ jsonrpc: '2.0', id, method, params });
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [, call] of this.pending) {
      if (call.timer) clearTimeout(call.timer);
      call.reject(err);
    }
    this.pending.clear();
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const id = msg.id;
    const method = msg.method;

    // 响应
    if (typeof method !== 'string' && typeof id === 'number') {
      const call = this.pending.get(id);
      if (!call) return;
      this.pending.delete(id);
      if (call.timer) clearTimeout(call.timer);
      if (msg.error && typeof msg.error === 'object') {
        const errText = (msg.error as { message?: unknown }).message;
        call.reject(new Error(typeof errText === 'string' ? errText : 'Sidecar RPC error'));
      } else {
        call.resolve(msg.result);
      }
      return;
    }

    if (typeof method !== 'string') return;

    // 通知（无 id）
    if (id === undefined || id === null) {
      this.handleNotification(method, msg.params);
      return;
    }

    // Sidecar 发来的反向请求
    void this.handleRequest(method, msg.params)
      .then((result) => {
        this.writeRaw({ jsonrpc: '2.0', id, result: result ?? {} });
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.writeRaw({ jsonrpc: '2.0', id, error: { code: -32000, message } });
      });
  }

  private handleNotification(method: string, params: unknown): void {
    const p = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
    if (method === 'ide/postToWebview') {
      if (p.message !== undefined) {
        this.options.callbacks.onHostMessage(p.message);
      }
      return;
    }
    if (method === 'ide/log') {
      const channel = typeof p.channel === 'string' ? p.channel : 'host';
      const line = typeof p.line === 'string' ? p.line : '';
      if (line) this.options.callbacks.onLog?.(channel, line);
      return;
    }
    if (method === 'host/setKeepAwake' || method === 'ide/setKeepAwake') {
      const active =
        typeof params === 'boolean'
          ? params
          : typeof p.active === 'boolean'
            ? p.active
            : typeof p.enabled === 'boolean'
              ? p.enabled
              : typeof p.holding === 'boolean'
                ? p.holding
                : typeof p.keepAwake === 'boolean'
                  ? p.keepAwake
                  : undefined;
      if (active !== undefined) this.options.callbacks.onSetKeepAwake?.(active);
    }
  }

  private async handleRequest(method: string, params: unknown): Promise<unknown> {
    const p = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};

    switch (method) {
      case 'ide/focusChatView':
        this.options.callbacks.onFocusWindow();
        return {};
      case 'ide/openExternal': {
        const url = typeof p.url === 'string' ? p.url : '';
        const opened = url ? await this.options.callbacks.onOpenExternal(url) : false;
        return { opened };
      }
      case 'ide/openLocalFolder': {
        const folderPath = typeof p.path === 'string' ? p.path : '';
        const opened =
          folderPath && this.options.callbacks.onOpenLocalFolder
            ? await this.options.callbacks.onOpenLocalFolder(folderPath)
            : false;
        return { opened };
      }
      case 'ide/writeClipboard': {
        if (typeof p.text === 'string') {
          this.options.callbacks.onWriteClipboard(p.text);
        }
        return {};
      }
      case 'ide/pickOpenDialog': {
        const paths = await this.options.callbacks.onPickOpenDialog(p);
        return { paths };
      }
      case 'ide/openProjectWindow': {
        const target = typeof p.path === 'string' ? p.path.trim() : '';
        if (target) {
          this.switchProjectFolder(target);
          await this.options.callbacks.onOpenProjectWindow(target);
        }
        return {};
      }
      case 'ide/confirm': {
        const message = typeof p.message === 'string' ? p.message : 'Halo';
        const detail = typeof p.detail === 'string' ? p.detail : '';
        const action = typeof p.action === 'string' ? p.action : 'OK';
        const confirmed = await this.options.callbacks.onConfirm(message, detail, action);
        return { confirmed };
      }
      case 'ide/showMessage': {
        const rawLevel = p.level;
        const level = rawLevel === 'warning' || rawLevel === 'error' ? rawLevel : 'info';
        const message = typeof p.message === 'string' ? p.message : '';
        const actions = Array.isArray(p.actions)
          ? p.actions.filter((a): a is string => typeof a === 'string')
          : [];
        const action = await this.options.callbacks.onShowMessage(level, message, actions);
        return { action: action ?? null };
      }
      case 'ide/secretGet': {
        const key = typeof p.key === 'string' ? p.key : '';
        const value = key ? await this.options.secrets.get(key) : undefined;
        return { value: value ?? null };
      }
      case 'ide/secretStore': {
        const key = typeof p.key === 'string' ? p.key : '';
        const value = typeof p.value === 'string' ? p.value : '';
        if (key) await this.options.secrets.store(key, value);
        return {};
      }
      case 'ide/secretDelete': {
        const key = typeof p.key === 'string' ? p.key : '';
        if (key) await this.options.secrets.delete(key);
        return {};
      }
      case 'ide/findFiles': {
        this.searchAbort?.abort();
        const controller = new AbortController();
        this.searchAbort = controller;
        const query = typeof p.query === 'string' ? p.query : '';
        try {
          const items = await searchLocalProjectFiles(this.currentProjectPath, query, 50, controller.signal);
          return { items: controller.signal.aborted ? [] : items };
        } finally {
          if (this.searchAbort === controller) {
            this.searchAbort = undefined;
          }
        }
      }
      case 'ide/pickQuickItem':
        return { id: null };
      case 'ide/input':
        return { value: null };
      case 'ide/runInTerminal': {
        const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : 'Halo';
        const cwd = typeof p.cwd === 'string' && p.cwd.trim() ? p.cwd.trim() : this.currentProjectPath;
        const commands = Array.isArray(p.commands)
          ? p.commands.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
          : [];
        const env =
          p.env && typeof p.env === 'object' && !Array.isArray(p.env)
            ? Object.fromEntries(
                Object.entries(p.env as Record<string, unknown>).filter(
                  (entry): entry is [string, string] => typeof entry[1] === 'string',
                ),
              )
            : undefined;
        if (commands.length === 0) {
          throw new Error('No terminal commands provided');
        }
        const termOpts = { name, cwd, commands, ...(env ? { env } : {}) };
        if (this.options.callbacks.onRunInTerminal) {
          await this.options.callbacks.onRunInTerminal(termOpts);
        } else {
          await launchSystemTerminal(termOpts);
        }
        return {};
      }
      case 'ide/saveAll':
      case 'ide/openFile':
      case 'ide/openDiff':
      default:
        return {};
    }
  }
}
