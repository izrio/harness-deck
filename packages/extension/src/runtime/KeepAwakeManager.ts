/**
 * 运行中防系统空闲休眠（Keep Awake）：
 * - 仅阻止系统因空闲挂起，允许显示器息屏与合盖休眠；
 * - 优先使用宿主原生 `powerSaveBlocker` 代理，否则按平台降级到 caffeinate / systemd-inhibit / PowerShell；
 * - 所有外部命令缺失、启动失败或异常退出均静默降级为 no-op，不阻塞主流程。
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { isWslEnvironment } from './wsl.ts';

export interface KeepAwakeNativeBlocker {
  start(): void;
  stop(): void;
}

export type KeepAwakeSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface KeepAwakeManagerOptions {
  readonly enabled?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly spawn?: KeepAwakeSpawn;
  readonly nativeBlocker?: KeepAwakeNativeBlocker;
  readonly isWsl?: () => boolean;
  readonly pid?: number;
  readonly retryBaseDelayMs?: number;
  readonly logger?: (message: string, detail?: unknown) => void;
}

const MAX_RETRY_ATTEMPTS = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;

/** ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x00000001)，进程退出时系统也会自动清理。 */
const WINDOWS_KEEP_AWAKE_SCRIPT = [
  "Add-Type -Namespace HaloKeepAwake -Name Native -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'",
  '[HaloKeepAwake.Native]::SetThreadExecutionState([uint32]2147483649) | Out-Null',
  'try { while ($true) { Start-Sleep -Seconds 3600 } } finally { [HaloKeepAwake.Native]::SetThreadExecutionState([uint32]2147483648) | Out-Null }',
].join('; ');

interface SpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
}

export class KeepAwakeManager {
  private enabled: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly spawnFn: KeepAwakeSpawn;
  private readonly nativeBlocker?: KeepAwakeNativeBlocker;
  private readonly isWslFn: () => boolean;
  private readonly pid: number;
  private readonly retryBaseDelayMs: number;
  private readonly logFn: (message: string, detail?: unknown) => void;

  private owners = new Set<string>();
  private child: ChildProcess | null = null;
  private nativeActive = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryAttempts = 0;
  private degraded = false;
  private disposed = false;

  constructor(options: KeepAwakeManagerOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.platform = options.platform ?? process.platform;
    this.spawnFn =
      options.spawn ??
      ((command, args, opts) => spawn(command, [...args], opts));
    this.nativeBlocker = options.nativeBlocker;
    this.isWslFn = options.isWsl ?? (() => isWslEnvironment());
    this.pid = options.pid ?? process.pid;
    this.retryBaseDelayMs = Math.max(1, options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
    this.logFn = options.logger ?? ((message, detail) => console.warn(`[KeepAwake] ${message}`, detail ?? ''));
  }

  acquire(ownerId: string): void {
    if (this.disposed || !ownerId) return;
    this.owners.add(ownerId);
    this.reconcile();
  }

  release(ownerId: string): void {
    if (this.disposed) return;
    this.owners.delete(ownerId);
    this.reconcile();
  }

  syncActiveOwners(ownerIds: ReadonlySet<string>): void {
    if (this.disposed) return;
    const hadOwners = this.owners.size > 0;
    const next = new Set<string>();
    for (const id of ownerIds) {
      if (id) next.add(id);
    }
    this.owners = next;
    if (next.size === 0 || !hadOwners) {
      // 全部释放后或从空闲进入新一轮持有周期，重置重试与降级状态。
      this.retryAttempts = 0;
      this.degraded = false;
    }
    this.reconcile();
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed) return;
    const changed = this.enabled !== enabled;
    this.enabled = enabled;
    if (enabled && changed) {
      this.retryAttempts = 0;
      this.degraded = false;
    }
    this.reconcile();
  }

  isHolding(): boolean {
    return !this.disposed && (this.nativeActive || this.child !== null);
  }

  getActiveCount(): number {
    return this.owners.size;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.owners.clear();
    this.stopLock();
  }

  private reconcile(): void {
    if (this.disposed || !this.enabled || this.owners.size === 0) {
      this.stopLock();
      if (this.owners.size === 0 || !this.enabled) {
        this.retryAttempts = 0;
        this.degraded = false;
      }
      return;
    }
    if (this.nativeActive || this.child || this.retryTimer || this.degraded) return;
    this.startLock();
  }

  private startLock(): void {
    if (this.nativeBlocker) {
      try {
        this.nativeBlocker.start();
        this.nativeActive = true;
      } catch (error) {
        this.nativeActive = false;
        this.degraded = true;
        this.logFn('native keep-awake blocker failed to start; disabling for this cycle', error);
      }
      return;
    }

    const spec = this.resolveSpawnSpec();
    if (!spec) {
      this.degraded = true;
      return;
    }

    const options: SpawnOptions =
      this.platform === 'win32'
        ? { stdio: 'ignore', windowsHide: true }
        : { stdio: 'ignore' };

    let child: ChildProcess;
    try {
      child = this.spawnFn(spec.command, spec.args, options);
    } catch (error) {
      this.handleStartFailure(error);
      return;
    }

    if (this.disposed || !this.enabled || this.owners.size === 0) {
      this.killChild(child);
      return;
    }

    this.child = child;
    let settled = false;
    const onFailure = (detail: unknown) => {
      if (settled) return;
      settled = true;
      if (this.child !== child) return;
      this.child = null;
      this.handleChildFailure(detail);
    };
    child.once('error', (error: Error) => onFailure(error));
    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      onFailure(new Error(`exited with code ${String(code)} signal ${String(signal)}`));
    });
  }

  private handleStartFailure(error: unknown): void {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      this.degraded = true;
      this.logFn('keep-awake command not found; falling back to no-op');
      return;
    }
    this.scheduleRetry(error);
  }

  private handleChildFailure(reason: unknown): void {
    if (this.disposed || !this.enabled || this.owners.size === 0) return;
    const code = (reason as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      this.degraded = true;
      this.logFn('keep-awake command not found; falling back to no-op');
      return;
    }
    this.scheduleRetry(reason);
  }

  private scheduleRetry(reason: unknown): void {
    if (this.disposed || !this.enabled || this.owners.size === 0) return;
    if (this.retryAttempts >= MAX_RETRY_ATTEMPTS) {
      this.degraded = true;
      this.logFn('keep-awake process kept exiting; falling back to no-op', reason);
      return;
    }

    this.retryAttempts += 1;
    const delayMs = this.retryBaseDelayMs * 2 ** (this.retryAttempts - 1);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.disposed || !this.enabled || this.owners.size === 0 || this.degraded || this.child) return;
      this.startLock();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private stopLock(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.nativeActive) {
      this.nativeActive = false;
      try {
        this.nativeBlocker?.stop();
      } catch (error) {
        this.logFn('native keep-awake blocker failed to stop', error);
      }
    }
    const child = this.child;
    this.child = null;
    if (child) this.killChild(child);
  }

  private killChild(child: ChildProcess): void {
    try {
      child.kill('SIGTERM');
    } catch {
      // 已退出或句柄失效时忽略
    }
  }

  private resolveSpawnSpec(): SpawnSpec | undefined {
    switch (this.platform) {
      case 'darwin':
        return { command: 'caffeinate', args: ['-i', '-w', String(this.pid)] };
      case 'linux':
        if (this.isWslFn()) return undefined;
        return {
          command: 'systemd-inhibit',
          args: [
            '--what=idle',
            '--who=Halo',
            '--why=Coding agent is running',
            '--mode=block',
            'sleep',
            'infinity',
          ],
        };
      case 'win32':
        return {
          command: 'powershell.exe',
          args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_KEEP_AWAKE_SCRIPT],
        };
      default:
        return undefined;
    }
  }
}
