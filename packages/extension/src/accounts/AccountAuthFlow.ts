/**
 * 官方渠道登录编排器（AccountAuthFlow）：
 *
 * 支持两种模式：
 * 1. 托管子进程 OAuth（Codex / Antigravity）：
 *    在受控隔离环境中启动官方 CLI 登录子进程，挂载 BrowserBridge 自动在宿主机打开 OAuth 页面，
 *    实时解析 stdout/stderr 中的授权链接与设备码并推送 `AccountLoginProgress` 给 Webview。
 * 2. IDE 集成终端交互引导（Claude Code / Pi / CodeBuddy / OpenCode / ZCode）：
 *    通过 `HostPlatform.runInTerminal` 注入隔离环境变量后启动官方 CLI 登录命令，
 *    同时后台轮询凭据文件落地，检测到登录成功后自动完成并刷新账号视图。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { AccountConfig, AccountLoginProgress } from '@harness-deck/shared';
import type { SecretStore } from '../host/HostPlatform.ts';
import { describeFetchError } from '../providers/proxyFetch.ts';
import { BrowserBridge, extractAuthUrlsFromOutput, shouldEnableBrowserBridgeAsync } from '../runtime/browserBridge.ts';
import { extraSearchDirsForCommand, locateExecutable } from '../runtime/locate.ts';
import { locateClaude } from '../claude/locate.ts';
import { locateCodebuddy } from '../codebuddy/locate.ts';
import { locateCodex } from '../codex/locate.ts';
import { locatePi } from '../pi/locate.ts';
import { locateZcode } from '../zcode/locate.ts';
import { accountSlotSecretKey, isSystemAccountId, systemAccountId } from './AccountStore.ts';
import {
  antigravityQuotaEnvForAccount,
  clearCodebuddyDiskAuth,
  prepareAccountLaunchPatch,
  readAntigravityDiskTokenRaw,
  readAntigravityPrimaryTokenRaw,
  readCodebuddyDiskAuthSnapshot,
  SYSTEM_ANTIGRAVITY_LOGGED_OUT_SECRET_KEY,
  writeCodebuddyDiskAuthSnapshot,
} from './AccountIsolation.ts';
import { inspectOfficialAccount } from './AccountInspector.ts';

const DEVICE_CODE_RE = /\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/u;
/** 官方 CLI 提示用户粘贴授权码 / 回调地址（如 `agy acp --login` 的 "paste the authorization code"）。 */
const AUTH_CODE_PROMPT_RE =
  /paste\s+(?:the\s+|your\s+)?(?:authori[sz]ation|auth|verification)\s+code|enter\s+(?:the\s+|your\s+)?(?:authori[sz]ation|auth)\s+code|full\s+url\s+of\s+the\s+page\s+you\s+land\s+on/iu;
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const TERMINAL_POLL_INTERVAL_MS = 2_000;
const URL_FLUSH_DEBOUNCE_MS = 150;
const PROCESS_KILL_GRACE_MS = 1_500;
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const CONFLICTING_HOST_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_API_KEY',
  'CODEBUDDY_API_KEY',
  'CODEBUDDY_COOKIE',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
] as const;

/** 判断官方 CLI 输出是否在等待用户粘贴授权码。 */
export function detectAuthCodePrompt(output: string): boolean {
  return AUTH_CODE_PROMPT_RE.test(output);
}

export interface AccountLoginHostDeps {
  readonly storageRoot: string;
  readonly workspacePath: () => string;
  readonly processEnv: () => Record<string, string | undefined>;
  readonly settingsGet: <T>(key: string, defaultValue: T) => T;
  readonly getManagedExecutable?: (backendId: string) => string | undefined;
  readonly secrets: SecretStore;
  readonly openExternal: (url: string) => Promise<boolean>;
  readonly runInTerminal: (options: {
    readonly name: string;
    readonly cwd: string;
    readonly commands: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
  }) => Promise<void>;
  readonly log: (line: string) => void;
  readonly onProgress: (progress: AccountLoginProgress | undefined) => void;
  readonly onComplete: (accountId: string, backendId: string) => Promise<void>;
}

interface ActiveLoginSession {
  readonly accountId: string;
  readonly backendId: string;
  cancel: () => void;
  /** 把用户粘贴的授权码写入登录子进程 stdin；仅托管 OAuth 子进程提供。 */
  submitCode?: (code: string) => boolean;
  /** 手动立即检测终端登录凭据是否已落地；仅终端引导登录提供。 */
  checkNow?: () => Promise<'completed' | 'pending'>;
}

function shellQuote(value: string): string {
  if (/^[a-zA-Z0-9_./:-]+$/u.test(value)) return value;
  if (process.platform === 'win32') {
    return `"${value.replace(/"/gu, '\\"')}"`;
  }
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

function killProcessTree(child: ChildProcess, graceMs = PROCESS_KILL_GRACE_MS): void {
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    return;
  }
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        try {
          child.kill();
        } catch {
          // ignore
        }
      });
      killer.unref?.();
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  const forceTimer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }, graceMs);
  forceTimer.unref?.();
  child.once('exit', () => clearTimeout(forceTimer));
}

export function buildTerminalEnvPrefix(
  env: Readonly<Record<string, string>>,
  unsetKeys: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
): string {
  const entries = Object.entries(env).filter(([k, v]) => SAFE_ENV_KEY_RE.test(k) && v.length > 0);
  const injectedKeys = new Set(entries.map(([k]) => k));
  const safeUnset = [...new Set(unsetKeys)].filter((k) => SAFE_ENV_KEY_RE.test(k) && !injectedKeys.has(k));
  if (platform === 'win32') {
    if (safeUnset.length === 0) return '';
    return `${safeUnset.map((k) => `Remove-Item Env:${k} -ErrorAction SilentlyContinue;`).join(' ')} `;
  }
  if (safeUnset.length === 0 && entries.length === 0) return '';
  if (safeUnset.length === 0) {
    return `${entries.map(([k, v]) => `${k}=${shellQuote(v)}`).join(' ')} `;
  }
  const parts = [
    'env',
    ...safeUnset.map((k) => `-u ${k}`),
    ...entries.map(([k, v]) => `${k}=${shellQuote(v)}`),
  ];
  return `${parts.join(' ')} `;
}

export class AccountAuthFlowManager {
  private active: ActiveLoginSession | undefined;
  private currentProgress: AccountLoginProgress | undefined;
  private loginGeneration = 0;
  private codebuddyDiskChain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: AccountLoginHostDeps) {}

  private runCodebuddyDiskOp<T>(op: () => Promise<T>): Promise<T> {
    const next = this.codebuddyDiskChain.then(op, op);
    this.codebuddyDiskChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  get progress(): AccountLoginProgress | undefined {
    return this.currentProgress;
  }

  /** 若当前正在执行 CodeBuddy 官方登录（独占本机磁盘 OAuth 槽位），返回目标账号 ID。 */
  get activeCodebuddyLoginAccountId(): string | undefined {
    if (this.active && this.active.backendId.toLowerCase() === 'codebuddy') {
      return this.active.accountId;
    }
    if (
      this.currentProgress &&
      this.currentProgress.backendId.toLowerCase() === 'codebuddy' &&
      this.currentProgress.phase === 'starting'
    ) {
      return this.currentProgress.accountId;
    }
    return undefined;
  }

  private emit(progress: AccountLoginProgress | undefined): void {
    this.currentProgress = progress;
    this.deps.onProgress(progress);
  }

  /**
   * 取消进行中的登录；`dismiss` 为 true 时同时清除进度（关闭弹窗）。
   * 登录已结束（成功 / 失败 / 已取消）时没有活动会话，此时直接清除残留进度，保证弹窗能关闭。
   */
  cancel(accountId?: string, options?: { readonly dismiss?: boolean }): void {
    if (!this.active) {
      if (this.currentProgress && (!accountId || this.currentProgress.accountId === accountId)) {
        this.loginGeneration += 1;
        this.emit(undefined);
      }
      return;
    }
    if (accountId && this.active.accountId !== accountId) return;
    this.loginGeneration += 1;
    const prev = this.active;
    this.active = undefined;
    prev.cancel();
    if (options?.dismiss) {
      this.emit(undefined);
      return;
    }
    this.emit({
      accountId: prev.accountId,
      backendId: prev.backendId,
      phase: 'cancelled',
    });
  }

  /** 提交用户从浏览器授权页拿到的授权码（或回调页完整网址）。返回是否已交给登录进程。 */
  submitAuthCode(accountId: string | undefined, code: string): boolean {
    const reject = (): false => {
      if (this.currentProgress && (!accountId || this.currentProgress.accountId === accountId)) {
        this.emit({
          ...this.currentProgress,
          codeRejectedCount: (this.currentProgress.codeRejectedCount ?? 0) + 1,
        });
      }
      return false;
    };
    const session = this.active;
    if (!session?.submitCode) return reject();
    if (accountId && session.accountId !== accountId) return false;
    const trimmed = code.trim();
    if (!trimmed) return reject();
    const accepted = session.submitCode(trimmed);
    if (!accepted) return reject();
    return true;
  }

  /** 立即检测终端引导登录凭据是否已落地；检测到则立刻完成登录并刷新账号状态。 */
  async checkNow(accountId?: string): Promise<'completed' | 'pending' | 'inactive'> {
    const session = this.active;
    if (!session?.checkNow) return 'inactive';
    if (accountId && session.accountId !== accountId) return 'inactive';
    return await session.checkNow();
  }

  dispose(): void {
    this.loginGeneration += 1;
    const prev = this.active;
    this.active = undefined;
    prev?.cancel();
    this.currentProgress = undefined;
  }

  async startLogin(params: {
    readonly backendId: string;
    readonly backendName: string;
    readonly accountId: string;
    readonly account?: AccountConfig;
    readonly acpCommand?: string;
    readonly previousActiveAccountId?: string;
    readonly validAccountIds?: ReadonlySet<string>;
  }): Promise<void> {
    const { backendId, backendName, accountId, account, acpCommand, previousActiveAccountId, validAccountIds } = params;
    const generation = ++this.loginGeneration;
    // 先结束前一个未完成的登录会话
    if (this.active) {
      const prev = this.active;
      this.active = undefined;
      prev.cancel();
    }

    // 在任何 await 之前先登记可取消占位，杜绝并发 startLogin / cancel / dispose 竞态
    let cancelledBeforeStart = false;
    const placeholder: ActiveLoginSession = {
      accountId,
      backendId,
      cancel: () => {
        cancelledBeforeStart = true;
      },
    };
    this.active = placeholder;
    const isStale = () => cancelledBeforeStart || generation !== this.loginGeneration;

    const baseEnv = this.deps.processEnv();
    this.emit({ accountId, backendId, phase: 'starting' });

    const normalized = backendId.toLowerCase();

    // 1. 托管子进程 OAuth 模式：Codex & Antigravity
    if (normalized === 'codex' || normalized === 'antigravity') {
      await this.runManagedCliOAuth({
        backendId,
        backendName,
        accountId,
        ...(account ? { account } : {}),
        ...(acpCommand ? { acpCommand } : {}),
        ...(previousActiveAccountId ? { previousActiveAccountId } : {}),
        baseEnv,
        generation,
        isStale,
      });
      return;
    }

    // 2. 交互终端引导模式：Claude Code / Pi / CodeBuddy / OpenCode / ZCode / 其它 ACP
    await this.runTerminalGuidedLogin({
      backendId,
      backendName,
      accountId,
      ...(account ? { account } : {}),
      ...(acpCommand ? { acpCommand } : {}),
      ...(previousActiveAccountId ? { previousActiveAccountId } : {}),
      ...(validAccountIds ? { validAccountIds } : {}),
      baseEnv,
      generation,
      isStale,
    });
  }

  private async resolveCommandForBackend(
    backendId: string,
    acpCommand: string | undefined,
    env: Readonly<Record<string, string | undefined>>,
  ): Promise<
    | {
        readonly command: string;
        readonly display: string;
        readonly args?: readonly string[];
        readonly extraEnv?: Readonly<Record<string, string>>;
      }
    | undefined
  > {
    const normalized = backendId.toLowerCase();
    const managedExec = this.deps.getManagedExecutable?.(backendId) ?? this.deps.getManagedExecutable?.(normalized);
    if (normalized === 'claude') {
      const configured = managedExec || this.deps.settingsGet<string>('claude.path', '');
      const loc = await locateClaude({ configuredPath: configured, env, platform: process.platform });
      return loc.kind === 'found' ? { command: loc.command, display: 'claude' } : undefined;
    }
    if (normalized === 'codex') {
      const configured = managedExec || this.deps.settingsGet<string>('codex.path', '');
      const loc = await locateCodex({ configuredPath: configured, env, platform: process.platform });
      return loc.kind === 'found' ? { command: loc.command, display: 'codex' } : undefined;
    }
    if (normalized === 'codebuddy') {
      const configured = managedExec || this.deps.settingsGet<string>('codebuddy.path', '');
      const loc = await locateCodebuddy({ configuredPath: configured, env, platform: process.platform });
      return loc.kind === 'found' ? { command: loc.command, display: 'codebuddy' } : undefined;
    }
    if (normalized === 'pi') {
      const configured = managedExec || this.deps.settingsGet<string>('pi.path', '');
      const loc = await locatePi({ configuredPath: configured, env, platform: process.platform });
      return loc.kind === 'found' ? { command: loc.command, display: 'pi' } : undefined;
    }
    if (normalized === 'zcode') {
      const configured = managedExec || this.deps.settingsGet<string>('zcode.path', '');
      const loc = await locateZcode({
        configuredPath: configured,
        env,
        platform: process.platform,
        fallbackNodePath: process.execPath,
      });
      if (loc.kind !== 'found') return undefined;
      return {
        command: loc.command,
        display: 'zcode',
        ...(loc.scriptArgs.length > 0 ? { args: loc.scriptArgs } : {}),
        ...(Object.keys(loc.extraEnv).length > 0 ? { extraEnv: loc.extraEnv } : {}),
      };
    }
    const targetCmd =
      managedExec || acpCommand?.trim() || (normalized === 'antigravity' ? 'agy' : normalized === 'opencode' ? 'opencode' : '');
    if (!targetCmd) return undefined;
    const loc = await locateExecutable(targetCmd, {
      env,
      platform: process.platform,
      extraDirs: extraSearchDirsForCommand(targetCmd, env, process.platform),
    });
    return loc.kind === 'found' ? { command: loc.command, display: targetCmd } : undefined;
  }

  private async runManagedCliOAuth(params: {
    readonly backendId: string;
    readonly backendName: string;
    readonly accountId: string;
    readonly account?: AccountConfig;
    readonly acpCommand?: string;
    readonly previousActiveAccountId?: string;
    readonly baseEnv: Readonly<Record<string, string | undefined>>;
    readonly generation: number;
    readonly isStale: () => boolean;
  }): Promise<void> {
    const { backendId, backendName, accountId, account, acpCommand, baseEnv, generation, isStale } = params;
    const normalized = backendId.toLowerCase();
    const resolved = await this.resolveCommandForBackend(backendId, acpCommand, baseEnv);
    if (isStale()) return;
    if (!resolved) {
      if (this.active?.accountId === accountId && this.active?.backendId === backendId) {
        this.active = undefined;
      }
      this.emit({
        accountId,
        backendId,
        phase: 'failed',
        message: `${backendName} CLI not found`,
      });
      return;
    }

    let patch: Awaited<ReturnType<typeof prepareAccountLaunchPatch>>;
    try {
      patch = await prepareAccountLaunchPatch({
        backendId,
        accountId,
        ...(account ? { account } : {}),
        storageRoot: this.deps.storageRoot,
        baseEnv,
        secrets: this.deps.secrets,
        activateSlot: false,
      });
    } catch (error) {
      if (isStale()) return;
      if (this.active?.accountId === accountId && this.active?.backendId === backendId) {
        this.active = undefined;
      }
      this.emit({
        accountId,
        backendId,
        phase: 'failed',
        message: describeFetchError(error),
      });
      return;
    }
    if (isStale()) return;

    let launchEnv: Record<string, string | undefined> = { ...patch.env };
    let bridge: BrowserBridge | undefined;
    let openedUrl = false;
    let latestAuthUrl: string | undefined;
    let latestDeviceCode: string | undefined;
    let awaitingCode = false;
    let outputTail = '';

    const emitWaitingBrowser = (): void => {
      if (isStale()) return;
      this.emit({
        accountId,
        backendId,
        phase: 'waiting-browser',
        ...(latestAuthUrl ? { authUrl: latestAuthUrl } : {}),
        ...(latestDeviceCode ? { deviceCode: latestDeviceCode } : {}),
        ...(awaitingCode ? { needsAuthCode: true } : {}),
      });
    };

    const handleUrl = (url: string): void => {
      if (isStale()) return;
      const isLongerExtension = Boolean(latestAuthUrl && url !== latestAuthUrl && url.startsWith(latestAuthUrl));
      if (latestAuthUrl !== url) {
        latestAuthUrl = url;
        emitWaitingBrowser();
      }
      if (!openedUrl || isLongerExtension) {
        openedUrl = true;
        void this.deps.openExternal(url);
      }
    };

    const enableBridge = await shouldEnableBrowserBridgeAsync(launchEnv, process.platform);
    if (isStale()) return;
    if (enableBridge) {
      try {
        bridge = new BrowserBridge({
          storageRoot: this.deps.storageRoot,
          onOpenUrl: handleUrl,
          log: this.deps.log,
        });
        await bridge.start();
        if (isStale()) {
          await bridge.dispose();
          return;
        }
        if (bridge.running) {
          launchEnv = bridge.patchEnv(launchEnv);
        }
      } catch (err) {
        this.deps.log(`启动登录浏览器桥接失败：${describeFetchError(err)}`);
      }
    }
    if (isStale()) {
      await bridge?.dispose();
      return;
    }

    const args = normalized === 'codex' ? ['login'] : ['acp', '--login', ...(patch.extraArgs ?? [])];
    // stdin 保持为管道：部分官方 CLI（如 `agy acp --login`）在浏览器授权后需要用户粘贴授权码 / 回调地址
    let child: ChildProcess;
    try {
      child = spawn(resolved.command, args, {
        cwd: this.deps.workspacePath(),
        env: launchEnv as NodeJS.ProcessEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      await bridge?.dispose();
      if (isStale()) return;
      if (this.active?.accountId === accountId && this.active?.backendId === backendId) {
        this.active = undefined;
      }
      this.emit({
        accountId,
        backendId,
        phase: 'failed',
        message: describeFetchError(error),
      });
      return;
    }
    if (isStale()) {
      killProcessTree(child);
      await bridge?.dispose();
      return;
    }
    child.stdin?.on('error', () => undefined);

    let finished = false;
    let cancelled = false;
    let stderrTail = '';
    const flushTimers = new Set<ReturnType<typeof setTimeout>>();

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      for (const ft of flushTimers) clearTimeout(ft);
      flushTimers.clear();
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
      void bridge?.dispose();
    };

    const session: ActiveLoginSession = {
      accountId,
      backendId,
      cancel: () => {
        if (finished) return;
        cancelled = true;
        finished = true;
        killProcessTree(child);
        cleanup();
      },
      submitCode: (code: string) => {
        if (finished || isStale() || !awaitingCode || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
          return false;
        }
        child.stdin.write(`${code}\n`);
        awaitingCode = false;
        outputTail = '';
        this.emit({ accountId, backendId, phase: 'verifying' });
        return true;
      },
    };

    const timer = setTimeout(() => {
      if (finished || isStale()) return;
      finished = true;
      this.loginGeneration += 1;
      killProcessTree(child);
      cleanup();
      if (this.active === session) this.active = undefined;
      this.emit({
        accountId,
        backendId,
        phase: 'failed',
        message: 'Login timed out',
      });
    }, LOGIN_TIMEOUT_MS);
    timer.unref?.();

    this.active = session;

    this.emit({
      accountId,
      backendId,
      phase: 'waiting-browser',
      command: `${resolved.display} ${args.join(' ')}`,
    });

    const observeLine = (raw: string): void => {
      if (isStale()) return;
      const urls = extractAuthUrlsFromOutput(raw);
      if (urls[0]) handleUrl(urls[0]);
      const codeMatch = DEVICE_CODE_RE.exec(raw);
      if (codeMatch?.[1] && latestDeviceCode !== codeMatch[1]) {
        latestDeviceCode = codeMatch[1];
        emitWaitingBrowser();
      }
      // 输出可能被拆分成多个 chunk，拼接尾部后再识别「粘贴授权码」提示
      outputTail = `${outputTail}${raw}`.slice(-4_000);
      if (!awaitingCode && detectAuthCodePrompt(outputTail)) {
        awaitingCode = true;
        emitWaitingBrowser();
      }
    };

    const createStreamLineBuffer = () => {
      let pending = '';
      let lastFlushedPartial = '';
      let flushTimer: ReturnType<typeof setTimeout> | undefined;

      const clearFlush = () => {
        if (!flushTimer) return;
        clearTimeout(flushTimer);
        flushTimers.delete(flushTimer);
        flushTimer = undefined;
      };

      const flushPartial = () => {
        clearFlush();
        if (!pending) return;
        const text = lastFlushedPartial ? `${lastFlushedPartial}${pending}` : pending;
        lastFlushedPartial = /\s$/u.test(text) ? '' : text;
        pending = '';
        observeLine(text);
      };

      return (chunk: string) => {
        pending += chunk;
        const parts = pending.split(/\r?\n/u);
        pending = parts.pop() ?? '';
        for (let i = 0; i < parts.length; i += 1) {
          const line = parts[i] ?? '';
          const combined = i === 0 && lastFlushedPartial ? `${lastFlushedPartial}${line}` : line;
          if (i === 0) lastFlushedPartial = '';
          observeLine(combined);
        }
        clearFlush();
        if (pending && !finished && !isStale()) {
          flushTimer = setTimeout(flushPartial, URL_FLUSH_DEBOUNCE_MS);
          flushTimer.unref?.();
          flushTimers.add(flushTimer);
        }
      };
    };

    const pushStdout = createStreamLineBuffer();
    const pushStderr = createStreamLineBuffer();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => pushStdout(chunk));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-2_000);
      pushStderr(chunk);
    });

    child.on('error', (error) => {
      if (finished) return;
      finished = true;
      cleanup();
      if (this.active === session) this.active = undefined;
      if (generation !== this.loginGeneration) return;
      this.emit({
        accountId,
        backendId,
        phase: 'failed',
        message: describeFetchError(error),
      });
    });

    child.on('exit', (code) => {
      if (finished) return;
      finished = true;
      cleanup();
      if (this.active === session) this.active = undefined;
      if (cancelled || generation !== this.loginGeneration) return;

      void (async () => {
        try {
          if (code !== 0) {
            if (generation !== this.loginGeneration) return;
            this.emit({
              accountId,
              backendId,
              phase: 'failed',
              message: stderrTail.trim().split('\n').slice(-3).join(' ') || `Exit code ${String(code)}`,
            });
            return;
          }

          if (generation !== this.loginGeneration) return;
          this.emit({ accountId, backendId, phase: 'verifying' });
          if (normalized === 'antigravity') {
            const slotEnv = isSystemAccountId(accountId)
              ? baseEnv
              : antigravityQuotaEnvForAccount(baseEnv, this.deps.storageRoot, backendId, accountId);
            if (isSystemAccountId(accountId)) {
              await this.deps.secrets.delete(SYSTEM_ANTIGRAVITY_LOGGED_OUT_SECRET_KEY).catch(() => undefined);
            }
            const newToken = isSystemAccountId(accountId)
              ? await readAntigravityDiskTokenRaw(slotEnv)
              : await readAntigravityPrimaryTokenRaw(slotEnv);
            if (generation !== this.loginGeneration) return;
            if (newToken) {
              await this.deps.secrets.store(accountSlotSecretKey(accountId), newToken);
            }
          }
          if (generation !== this.loginGeneration) return;
          await this.deps.onComplete(accountId, backendId);
          if (generation !== this.loginGeneration) return;
          this.emit({ accountId, backendId, phase: 'succeeded' });
        } catch (error) {
          if (generation !== this.loginGeneration) return;
          this.emit({
            accountId,
            backendId,
            phase: 'failed',
            message: describeFetchError(error),
          });
        }
      })();
    });
  }

  private async runTerminalGuidedLogin(params: {
    readonly backendId: string;
    readonly backendName: string;
    readonly accountId: string;
    readonly account?: AccountConfig;
    readonly acpCommand?: string;
    readonly previousActiveAccountId?: string;
    readonly validAccountIds?: ReadonlySet<string>;
    readonly baseEnv: Readonly<Record<string, string | undefined>>;
    readonly generation: number;
    readonly isStale: () => boolean;
  }): Promise<void> {
    const {
      backendId,
      backendName,
      accountId,
      account,
      acpCommand,
      previousActiveAccountId,
      validAccountIds,
      baseEnv,
      generation,
      isStale,
    } = params;
    const normalized = backendId.toLowerCase();
    const isCodebuddy = normalized === 'codebuddy';
    const isSystem = isSystemAccountId(accountId);
    const resolved = await this.resolveCommandForBackend(backendId, acpCommand, baseEnv);
    if (isStale()) return;

    // CodeBuddy OAuth 凭据存放在用户级 CodeBuddyExtension/Data/Public/auth/*.info（不随 CODEBUDDY_CONFIG_DIR 隔离）；
    // 登录独立新账号前先备份原磁盘凭据并清理旧槽位，避免 CLI 直接复用已有账号而不弹出登录。
    let backupCodebuddyDiskAuth: string | undefined;
    let initialCodebuddyDiskAuth: string | undefined;
    let codebuddyRestoreAttempted = false;

    const restoreCodebuddyIfNeeded = async () => {
      if (!isCodebuddy || !backupCodebuddyDiskAuth || codebuddyRestoreAttempted) return;
      codebuddyRestoreAttempted = true;
      if (!(await readCodebuddyDiskAuthSnapshot(baseEnv))) {
        await writeCodebuddyDiskAuthSnapshot(backupCodebuddyDiskAuth, baseEnv).catch(() => undefined);
      }
    };

    if (isCodebuddy) {
      const aborted = await this.runCodebuddyDiskOp(async () => {
        if (isStale()) return true;
        if (!isSystem) {
          const snapshot = await readCodebuddyDiskAuthSnapshot(baseEnv);
          if (isStale()) return true;
          backupCodebuddyDiskAuth = snapshot;
          if (backupCodebuddyDiskAuth) {
            const owner = previousActiveAccountId || systemAccountId('codebuddy');
            const canPersistOwner =
              isSystemAccountId(owner) || !validAccountIds || validAccountIds.has(owner);
            if (canPersistOwner && owner !== accountId) {
              await this.deps.secrets.store(accountSlotSecretKey(owner), backupCodebuddyDiskAuth);
            }
            await clearCodebuddyDiskAuth(baseEnv);
            if (isStale()) {
              await restoreCodebuddyIfNeeded();
              return true;
            }
          }
        } else {
          initialCodebuddyDiskAuth = (await readCodebuddyDiskAuthSnapshot(baseEnv))?.trim();
          if (isStale()) return true;
        }
        return false;
      });
      if (aborted || isStale()) return;
    }

    // 磁盘备份完成后立即挂接取消回滚，保证并发 startLogin(B) / cancel 能在 B 操作磁盘前排队恢复 A
    const preStartSession: ActiveLoginSession = {
      accountId,
      backendId,
      cancel: () => {
        void this.runCodebuddyDiskOp(restoreCodebuddyIfNeeded);
      },
    };
    this.active = preStartSession;

    let patch: Awaited<ReturnType<typeof prepareAccountLaunchPatch>>;
    try {
      patch = await prepareAccountLaunchPatch({
        backendId,
        accountId,
        ...(account ? { account } : {}),
        storageRoot: this.deps.storageRoot,
        baseEnv,
        secrets: this.deps.secrets,
        activateSlot: false,
      });
    } catch (error) {
      await this.runCodebuddyDiskOp(restoreCodebuddyIfNeeded);
      if (isStale()) return;
      if (this.active === preStartSession) this.active = undefined;
      this.emit({
        accountId,
        backendId,
        phase: 'failed',
        message: describeFetchError(error),
      });
      return;
    }
    if (isStale()) {
      await this.runCodebuddyDiskOp(restoreCodebuddyIfNeeded);
      return;
    }

    // 收集该账号特有的隔离环境变量（仅传差异项，避免污染用户终端的 PATH 等）
    const isolatedEnv: Record<string, string> = {};
    for (const key of [
      'CLAUDE_CONFIG_DIR',
      'CODEX_HOME',
      'PI_CODING_AGENT_DIR',
      'CODEBUDDY_CONFIG_DIR',
      'CODEBUDDY_INTERNET_ENVIRONMENT',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'ZCODE_CREDENTIAL_SECRET_FILE',
    ]) {
      const val = patch.env[key];
      if (val && val !== baseEnv[key]) {
        isolatedEnv[key] = val;
      }
    }
    if (!isSystem) {
      for (const key of CONFLICTING_HOST_ENV_KEYS) {
        const val = patch.env[key];
        if (val && val !== baseEnv[key]) {
          isolatedEnv[key] = val;
        }
      }
    }
    if (resolved?.extraEnv) {
      for (const [k, v] of Object.entries(resolved.extraEnv)) {
        if (v && v !== baseEnv[k]) {
          isolatedEnv[k] = v;
        }
      }
    }

    // 对非系统隔离账号显式剥离宿主冲突环境变量以及 patch.env 中已删除的键；
    // CodeBuddy 终端交互登录还需剥离任何残留的内存交接变量，确保新登录正常落盘到磁盘 .info 槽位。
    const unsetEnvKeys: string[] = [];
    const unsetSet = new Set<string>();
    if (isCodebuddy) {
      for (const key of ['CODEBUDDY_CREDENTIALS_IN_MEMORY', 'CODEBUDDY_AUTH_SNAPSHOT_PATH']) {
        if (baseEnv[key]) unsetSet.add(key);
      }
    }
    if (!isSystem) {
      for (const [key, baseVal] of Object.entries(baseEnv)) {
        if (!baseVal || !SAFE_ENV_KEY_RE.test(key)) continue;
        if (key in isolatedEnv) continue;
        const patchVal = patch.env[key];
        if (patchVal === undefined || patchVal === '') {
          unsetSet.add(key);
        }
      }
      for (const key of CONFLICTING_HOST_ENV_KEYS) {
        const baseVal = baseEnv[key];
        if (!baseVal || key in isolatedEnv) continue;
        // CodeBuddy 的 prepareAccountLaunchPatch 会先删除宿主 CODEBUDDY_API_KEY/COOKIE 再注入账号自有秘钥
        const isManagedCodebuddySecret =
          isCodebuddy && (key === 'CODEBUDDY_API_KEY' || key === 'CODEBUDDY_COOKIE') && Boolean(patch.env[key]);
        if (isManagedCodebuddySecret) continue;
        unsetSet.add(key);
      }
    }
    unsetEnvKeys.push(...unsetSet);

    const bin = resolved?.command ? shellQuote(resolved.command) : (acpCommand?.trim() || normalized);
    const binWithArgs =
      resolved?.args && resolved.args.length > 0
        ? `${bin} ${resolved.args.map((arg) => shellQuote(arg)).join(' ')}`
        : bin;
    let cliCommand: string;
    if (normalized === 'claude') {
      cliCommand = `${binWithArgs}`;
    } else if (normalized === 'opencode') {
      cliCommand = `${binWithArgs} auth login`;
    } else if (normalized === 'pi') {
      cliCommand = `${binWithArgs}`;
    } else if (normalized === 'codebuddy') {
      cliCommand = `${binWithArgs}`;
    } else if (normalized === 'zcode') {
      cliCommand = `${binWithArgs}`;
    } else {
      cliCommand = binWithArgs;
    }

    const envPrefix = buildTerminalEnvPrefix(isolatedEnv, unsetEnvKeys);
    const displayCommand = `${envPrefix}${cliCommand}`;

    const termName = `Halo: ${backendName}${account ? ` (${account.label})` : ''}`;
    try {
      await this.deps.runInTerminal({
        name: termName,
        cwd: this.deps.workspacePath(),
        commands: [displayCommand],
        ...(Object.keys(isolatedEnv).length > 0 ? { env: isolatedEnv } : {}),
      });
    } catch (error) {
      await this.runCodebuddyDiskOp(restoreCodebuddyIfNeeded);
      if (isStale()) return;
      if (this.active === preStartSession) this.active = undefined;
      this.emit({
        accountId,
        backendId,
        phase: 'failed',
        command: displayCommand,
        message: describeFetchError(error),
      });
      return;
    }
    if (isStale()) {
      await this.runCodebuddyDiskOp(restoreCodebuddyIfNeeded);
      return;
    }

    this.emit({
      accountId,
      backendId,
      phase: 'waiting-terminal',
      command: displayCommand,
    });

    // 记录启动前的初始态（不改写 SecretStorage 槽位，避免跨账号串号）
    const initialCheck = await inspectOfficialAccount({
      backendId,
      accountId,
      ...(account ? { account } : {}),
      isActiveSlot: false,
      captureCodebuddyDiskAuth: false,
      storageRoot: this.deps.storageRoot,
      baseEnv,
      secrets: this.deps.secrets,
    });
    if (isStale()) {
      await this.runCodebuddyDiskOp(restoreCodebuddyIfNeeded);
      return;
    }
    const startedAuthenticated =
      (isCodebuddy && isSystem && Boolean(initialCodebuddyDiskAuth)) ||
      initialCheck.status === 'authenticated';
    let stopped = false;
    let inFlightCheck: Promise<'completed' | 'pending'> | undefined;
    let session!: ActiveLoginSession;

    const completeLogin = async (): Promise<'completed'> => {
      stopped = true;
      clearInterval(pollTimer);
      clearTimeout(timeoutTimer);
      if (this.active === session) this.active = undefined;
      if (generation !== this.loginGeneration) return 'completed';
      this.emit({
        accountId,
        backendId,
        phase: 'verifying',
        command: displayCommand,
      });
      try {
        await this.deps.onComplete(accountId, backendId);
        if (generation !== this.loginGeneration) return 'completed';
        this.emit({ accountId, backendId, phase: 'succeeded' });
      } catch (error) {
        if (generation !== this.loginGeneration) return 'completed';
        this.emit({
          accountId,
          backendId,
          phase: 'failed',
          command: displayCommand,
          message: describeFetchError(error),
        });
      }
      return 'completed';
    };

    const evaluateOnce = async (manual: boolean): Promise<'completed' | 'pending'> => {
      if (stopped || isStale()) return 'completed';
      if (isCodebuddy) {
        const result = await this.runCodebuddyDiskOp(async (): Promise<'completed' | 'matched' | 'pending'> => {
          if (stopped || isStale()) return 'completed';
          const diskRaw = (await readCodebuddyDiskAuthSnapshot(baseEnv))?.trim();
          if (stopped || isStale()) return 'completed';
          const hasFreshDisk = Boolean(diskRaw) && (!isSystem || diskRaw !== initialCodebuddyDiskAuth);
          if (hasFreshDisk || (manual && isSystem && Boolean(diskRaw))) {
            if (stopped || isStale()) return 'completed';
            await this.deps.secrets.store(accountSlotSecretKey(accountId), diskRaw!);
            if (stopped || isStale()) return 'completed';
            return 'matched';
          }
          // 兼容未写入磁盘 OAuth 槽位的凭据（如 configDir 内 auth.json 或 CODEBUDDY_API_KEY）；
          // 当磁盘内容与初始快照一致时绝不传 captureCodebuddyDiskAuth: true，避免重复无条件覆写槽位
          const shouldCaptureDisk = isSystem && Boolean(diskRaw) && diskRaw !== initialCodebuddyDiskAuth;
          const res = await inspectOfficialAccount({
            backendId,
            accountId,
            ...(account ? { account } : {}),
            isActiveSlot: shouldCaptureDisk,
            captureCodebuddyDiskAuth: shouldCaptureDisk,
            storageRoot: this.deps.storageRoot,
            baseEnv,
            secrets: this.deps.secrets,
          });
          if (stopped || isStale()) return 'completed';
          const matched = !isSystem
            ? res.status === 'authenticated' && !startedAuthenticated
            : res.status === 'authenticated' &&
              (manual ||
                !startedAuthenticated ||
                res.identity !== initialCheck.identity ||
                res.expiresAt !== initialCheck.expiresAt);
          return matched ? 'matched' : 'pending';
        });
        if (result === 'matched') {
          if (stopped || isStale()) return 'completed';
          return await completeLogin();
        }
        return result;
      }

      const res = await inspectOfficialAccount({
        backendId,
        accountId,
        ...(account ? { account } : {}),
        storageRoot: this.deps.storageRoot,
        baseEnv,
        secrets: this.deps.secrets,
      });
      if (stopped || isStale()) return 'completed';
      const identityChanged = res.identity !== initialCheck.identity || res.expiresAt !== initialCheck.expiresAt;
      const becameAuthenticated = res.status === 'authenticated' && (!startedAuthenticated || identityChanged);
      if (becameAuthenticated) {
        return await completeLogin();
      }
      return 'pending';
    };

    const runCheck = async (manual: boolean): Promise<'completed' | 'pending'> => {
      if (stopped || isStale()) return 'completed';
      if (inFlightCheck) {
        const prev = await inFlightCheck;
        if (prev === 'completed' || stopped || isStale() || !manual) return prev;
      }
      const task = evaluateOnce(manual)
        .catch((error): 'pending' => {
          this.deps.log(`检测终端登录状态失败：${describeFetchError(error)}`);
          return 'pending';
        })
        .finally(() => {
          if (inFlightCheck === task) inFlightCheck = undefined;
        });
      inFlightCheck = task;
      const outcome = await task;
      if (manual && outcome === 'pending' && !stopped && !isStale()) {
        this.emit({
          accountId,
          backendId,
          phase: 'waiting-terminal',
          command: displayCommand,
          notDetectedCount: (this.currentProgress?.notDetectedCount ?? 0) + 1,
        });
      }
      return outcome;
    };

    const pollTimer = setInterval(() => {
      if (stopped || isStale()) return;
      void runCheck(false);
    }, TERMINAL_POLL_INTERVAL_MS);
    pollTimer.unref?.();

    const timeoutTimer = setTimeout(() => {
      if (stopped || isStale()) return;
      stopped = true;
      clearInterval(pollTimer);
      if (this.active === session) this.active = undefined;
      this.loginGeneration += 1;
      void this.runCodebuddyDiskOp(restoreCodebuddyIfNeeded);
      this.emit({
        accountId,
        backendId,
        phase: 'failed',
        command: displayCommand,
        message: 'Login timed out',
      });
    }, LOGIN_TIMEOUT_MS);
    timeoutTimer.unref?.();

    session = {
      accountId,
      backendId,
      cancel: () => {
        if (stopped) return;
        stopped = true;
        clearInterval(pollTimer);
        clearTimeout(timeoutTimer);
        void this.runCodebuddyDiskOp(restoreCodebuddyIfNeeded);
      },
      checkNow: () => runCheck(true),
    };
    this.active = session;
  }
}
