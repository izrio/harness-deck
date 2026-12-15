/**
 * 跨平台纯 JS 内置终端会话管理器（参考 Kettu terminal-host 架构升级）：
 * - 零原生 C++ 编译依赖（VSIX / Sidecar 纯 JS 跨平台免编译）；
 * - Linux / macOS 自动通过系统 `python3` 打开真 PTY（FD 0 透传键盘输入，FD 3 独立控制窗口尺寸 TIOCSWINSZ）；
 * - Windows 或无 `python3` 环境自动降级为交互式 `child_process` Shell（PowerShell / cmd / $SHELL），
 *   关闭时通过 `taskkill /PID /T /F`（windowsHide）清理整个进程树；
 * - 512KB UTF-8 安全环形回放缓冲 + 5ms 前沿立即冲刷批处理（空闲零回显延迟，突发输出自动合包）；
 * - 实时输出流扫描（OSC 0/2 窗口标题、DECSET `?2004`/`?1049`、本地 dev-server URL 自动探测）；
 * - Linux `/proc` 零子进程前台命令探测（`busy` 忙态与 `autoTitle` 自动标题），支持手动重命名与批量关闭。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Writable } from 'node:stream';
import type { TerminalSessionView, TerminalState } from '@harness-deck/shared';
import {
  DEFAULT_REPLAY_MAX_BYTES,
  formatCommandTitle,
  TerminalOutputScanner,
  TerminalReplayBuffer,
} from './terminalOutputScanner.ts';

const MAX_TERMINALS = 12;
const OUTPUT_BATCH_MS = 5;
const BUSY_CHECK_DEBOUNCE_MS = 160;
const BUSY_POLL_INTERVAL_MS = 1_500;

/**
 * 极简 Python3 PTY 桥接脚本：
 * - FD 0：原始终端输入 -> PTY master
 * - FD 1：PTY master 输出 -> Node stdout
 * - FD 3：窗口尺寸控制通道（每行 `cols,rows\n` -> TIOCSWINSZ）
 */
const PYTHON_PTY_BRIDGE = `
import fcntl, os, pty, select, signal, struct, sys, termios
shell = sys.argv[1]
cols = int(sys.argv[2])
rows = int(sys.argv[3])
pid, master = pty.fork()
if pid == 0:
    os.environ.setdefault("TERM", "xterm-256color")
    os.environ.setdefault("COLORTERM", "truecolor")
    os.execvp(shell, [shell, "-i"])
def set_size(c, r):
    try:
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except Exception:
        pass
set_size(cols, rows)
def on_term(_signum, _frame):
    try:
        os.kill(pid, signal.SIGHUP)
    except OSError:
        pass
    sys.exit(0)
signal.signal(signal.SIGTERM, on_term)
signal.signal(signal.SIGHUP, on_term)
ctrl_fd = 3
fds = [master, 0]
try:
    os.fstat(ctrl_fd)
    fds.append(ctrl_fd)
except OSError:
    ctrl_fd = -1
ctrl_buf = b""
while True:
    try:
        rlist, _, _ = select.select(fds, [], [], 0.2)
    except (OSError, ValueError):
        break
    if master in rlist:
        try:
            data = os.read(master, 8192)
            if not data:
                break
            os.write(1, data)
        except OSError:
            break
    if 0 in rlist:
        try:
            data = os.read(0, 4096)
            if not data:
                break
            os.write(master, data)
        except OSError:
            break
    if ctrl_fd != -1 and ctrl_fd in rlist:
        try:
            chunk = os.read(ctrl_fd, 1024)
            if not chunk:
                fds.remove(ctrl_fd)
                ctrl_fd = -1
            else:
                ctrl_buf += chunk
                while b"\\n" in ctrl_buf:
                    line, ctrl_buf = ctrl_buf.split(b"\\n", 1)
                    parts = line.decode("ascii", "ignore").strip().split(",")
                    if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                        set_size(int(parts[0]), int(parts[1]))
        except OSError:
            if ctrl_fd in fds:
                fds.remove(ctrl_fd)
            ctrl_fd = -1
try:
    _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
except Exception:
    code = 0
sys.exit(code if isinstance(code, int) else 0)
`.trim();

let cachedPython3Available: boolean | undefined;

function hasPython3(): boolean {
  if (process.platform === 'win32') return false;
  if (cachedPython3Available !== undefined) return cachedPython3Available;
  try {
    const res = spawnSync('python3', ['--version'], { timeout: 2_000, stdio: 'ignore', windowsHide: true });
    cachedPython3Available = res.status === 0;
  } catch {
    cachedPython3Available = false;
  }
  return cachedPython3Available;
}

function defaultShell(): { readonly file: string; readonly args: readonly string[] } {
  if (process.platform === 'win32') {
    const ps = process.env.ComSpec && !process.env.PSModulePath ? process.env.ComSpec : 'powershell.exe';
    return ps.toLowerCase().includes('powershell') ? { file: ps, args: ['-NoLogo'] } : { file: ps, args: [] };
  }
  const sh = process.env.SHELL || '/bin/bash';
  return { file: sh, args: ['-i'] };
}

/** 清理宿主 Electron 环境变量，保持终端子进程环境干净。 */
function buildCleanShellEnv(baseEnv: NodeJS.ProcessEnv, cols: number, rows: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.startsWith('ELECTRON_')) continue;
    env[key] = value;
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'Halo';
  env.COLUMNS = String(cols);
  env.LINES = String(rows);
  if (process.platform === 'darwin' && !env.LANG) {
    env.LANG = 'en_US.UTF-8';
  }
  return env;
}

/** 从 Linux `/proc/<pid>/stat` 解析 `(state, pgrp, tpgid)`。 */
export function parseProcStat(raw: string): { readonly state: string; readonly pgrp: number; readonly tpgid: number } | undefined {
  const endComm = raw.lastIndexOf(')');
  if (endComm < 0) return undefined;
  const rest = raw.slice(endComm + 1).trim().split(/\s+/u);
  if (rest.length < 6) return undefined;
  const state = rest[0]!;
  const pgrp = Number(rest[2]);
  const tpgid = Number(rest[5]);
  if (!Number.isFinite(pgrp) || !Number.isFinite(tpgid)) return undefined;
  return { state, pgrp, tpgid };
}

/** 在 Linux / WSL2 下通过 `/proc` 零子进程探测 PTY 前台进程是否忙碌及命令标题。 */
async function probeLinuxForegroundCommand(
  bridgePid: number,
  usesPty: boolean,
): Promise<{ readonly busy: boolean; readonly commandTitle?: string } | undefined> {
  if (process.platform !== 'linux' || !Number.isInteger(bridgePid) || bridgePid <= 0) return undefined;
  try {
    let shellPid = bridgePid;
    if (usesPty) {
      const childrenRaw = await readFile(`/proc/${bridgePid}/task/${bridgePid}/children`, 'utf8').catch(() => '');
      const firstChild = Number(childrenRaw.trim().split(/\s+/u)[0]);
      if (!Number.isInteger(firstChild) || firstChild <= 0) return undefined;
      shellPid = firstChild;
    }

    const shellStatRaw = await readFile(`/proc/${shellPid}/stat`, 'utf8').catch(() => '');
    const shellStat = parseProcStat(shellStatRaw);
    if (!shellStat) return undefined;

    if (shellStat.tpgid > 0 && shellStat.tpgid !== shellStat.pgrp && shellStat.tpgid !== shellPid) {
      const fgStatRaw = await readFile(`/proc/${shellStat.tpgid}/stat`, 'utf8').catch(() => '');
      const fgStat = parseProcStat(fgStatRaw);
      if (fgStat && fgStat.state !== 'Z' && fgStat.state !== 'X') {
        const cmdlineRaw = await readFile(`/proc/${shellStat.tpgid}/cmdline`, 'utf8').catch(() => '');
        const argv = cmdlineRaw.split('\0').filter(Boolean);
        const title = formatCommandTitle(argv);
        return { busy: true, ...(title ? { commandTitle: title } : {}) };
      }
    }

    // 非 PTY 模式或某些子进程未切换进程组时，退回检查 shell 直接子进程
    const shellChildrenRaw = await readFile(`/proc/${shellPid}/task/${shellPid}/children`, 'utf8').catch(() => '');
    const childPids = shellChildrenRaw
      .trim()
      .split(/\s+/u)
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n > 0);
    for (const cpid of childPids) {
      const cStatRaw = await readFile(`/proc/${cpid}/stat`, 'utf8').catch(() => '');
      const cStat = parseProcStat(cStatRaw);
      if (!cStat || cStat.state === 'Z' || cStat.state === 'X') continue;
      const cmdlineRaw = await readFile(`/proc/${cpid}/cmdline`, 'utf8').catch(() => '');
      const argv = cmdlineRaw.split('\0').filter(Boolean);
      const title = formatCommandTitle(argv);
      return { busy: true, ...(title ? { commandTitle: title } : {}) };
    }

    return { busy: false };
  } catch {
    return undefined;
  }
}

interface ManagedTerminal {
  readonly id: string;
  readonly defaultTitle: string;
  customTitle?: string;
  autoTitle?: string;
  readonly cwd: string;
  readonly createdAt: number;
  lastActivityAt?: number;
  cols: number;
  rows: number;
  running: boolean;
  busy: boolean;
  exitCode?: number;
  generation: number;
  readonly replay: TerminalReplayBuffer;
  readonly scanner: TerminalOutputScanner;
  child?: ChildProcess;
  resizePipe?: Writable;
  usesPty: boolean;
  pendingOutput: string;
  lastFlushAt: number;
  flushTimer?: ReturnType<typeof setTimeout>;
  busyTimer?: ReturnType<typeof setTimeout>;
}

export interface EmbeddedTerminalManagerOptions {
  readonly onStateChange: (state: TerminalState) => void;
  readonly onOutput: (event: { readonly id: string; readonly data: string; readonly reset?: boolean }) => void;
  readonly getEnv?: () => NodeJS.ProcessEnv;
  readonly log?: (line: string) => void;
}

export class EmbeddedTerminalManager {
  private readonly sessions = new Map<string, ManagedTerminal>();
  private activeId?: string;
  private seq = 0;
  private disposed = false;
  private busyPollTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: EmbeddedTerminalManagerOptions) {
    if (process.platform === 'linux') {
      this.busyPollTimer = setInterval(() => {
        if (this.disposed) return;
        for (const session of this.sessions.values()) {
          if (session.running && session.busy) {
            void this.refreshBusyState(session, session.generation);
          }
        }
      }, BUSY_POLL_INTERVAL_MS);
      this.busyPollTimer.unref?.();
    }
  }

  getState(): TerminalState {
    const list: TerminalSessionView[] = [];
    for (const s of this.sessions.values()) {
      const effectiveTitle = s.customTitle || s.autoTitle || s.defaultTitle;
      list.push({
        id: s.id,
        title: effectiveTitle,
        ...(s.customTitle ? { customTitle: s.customTitle } : {}),
        ...(s.autoTitle ? { autoTitle: s.autoTitle } : {}),
        cwd: s.cwd,
        running: s.running,
        ...(s.busy ? { busy: true } : {}),
        ...(s.scanner.detectedUrl ? { detectedUrl: s.scanner.detectedUrl } : {}),
        ...(s.scanner.altScreen ? { altScreen: true } : {}),
        ...(s.scanner.bracketedPaste ? { bracketedPaste: true } : {}),
        ...(s.exitCode !== undefined ? { exitCode: s.exitCode } : {}),
        cols: s.cols,
        rows: s.rows,
        createdAt: s.createdAt,
        ...(s.lastActivityAt !== undefined ? { lastActivityAt: s.lastActivityAt } : {}),
      });
    }
    return {
      sessions: list,
      ...(this.activeId ? { activeId: this.activeId } : {}),
    };
  }

  getScrollback(id: string): string {
    return this.sessions.get(id)?.replay.snapshot() ?? '';
  }

  create(params: { readonly cwd: string; readonly title?: string; readonly cols?: number; readonly rows?: number }): TerminalSessionView {
    if (this.sessions.size >= MAX_TERMINALS) {
      const oldest =
        [...this.sessions.values()].find((s) => !s.running) ??
        [...this.sessions.values()].find((s) => !s.busy) ??
        [...this.sessions.values()][0];
      if (oldest) this.close(oldest.id);
    }
    this.seq += 1;
    const id = `term-${this.seq}`;
    const cols = Math.max(20, Math.min(400, params.cols ?? 80));
    const rows = Math.max(5, Math.min(200, params.rows ?? 24));
    const trimmedTitle = params.title?.trim();
    const defaultTitle = trimmedTitle || `${basename(params.cwd) || 'shell'} #${this.seq}`;
    const session: ManagedTerminal = {
      id,
      defaultTitle,
      ...(trimmedTitle ? { customTitle: trimmedTitle } : {}),
      cwd: params.cwd,
      createdAt: Date.now(),
      cols,
      rows,
      running: false,
      busy: false,
      generation: 0,
      replay: new TerminalReplayBuffer(DEFAULT_REPLAY_MAX_BYTES),
      scanner: new TerminalOutputScanner(),
      usesPty: false,
      pendingOutput: '',
      lastFlushAt: 0,
    };
    this.sessions.set(id, session);
    this.activeId = id;
    this.spawnProcess(session);
    this.emitState();
    return this.getState().sessions.find((s) => s.id === id)!;
  }

  select(id: string): void {
    if (!this.sessions.has(id)) return;
    this.activeId = id;
    this.emitState();
  }

  rename(id: string, title: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    const trimmed = title.trim().slice(0, 120);
    session.customTitle = trimmed || undefined;
    this.emitState();
  }

  write(id: string, data: string): void {
    const session = this.sessions.get(id);
    if (!session || !session.running || !session.child) return;
    if (!session.usesPty && data === '\x03') {
      try {
        session.child.kill('SIGINT');
      } catch {
        // ignore
      }
      this.scheduleBusyCheck(session);
      return;
    }
    try {
      session.child.stdin?.write(data);
      // 非 PTY 降级模式下回显输入，让用户能看到敲出的命令
      if (!session.usesPty) {
        const echo = data.replace(/\r(?!\n)/gu, '\r\n');
        this.appendOutput(session, echo);
      }
      if (data.includes('\r') || data.includes('\n') || data.includes('\x03') || data.includes('\x04')) {
        this.scheduleBusyCheck(session);
      }
    } catch {
      // ignore broken pipe
    }
  }

  resize(id: string, cols: number, rows: number): void {
    const session = this.sessions.get(id);
    if (!session) return;
    const nextCols = Math.max(20, Math.min(400, Math.round(cols)));
    const nextRows = Math.max(5, Math.min(200, Math.round(rows)));
    if (nextCols === session.cols && nextRows === session.rows) return;
    session.cols = nextCols;
    session.rows = nextRows;
    if (session.resizePipe && !session.resizePipe.destroyed) {
      try {
        session.resizePipe.write(`${session.cols},${session.rows}\n`);
      } catch {
        // ignore
      }
    }
  }

  clear(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.clearTimers(session);
    session.pendingOutput = '';
    session.replay.clear();
    this.options.onOutput({ id, data: '', reset: true });
  }

  restart(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.killChild(session);
    this.clearTimers(session);
    session.pendingOutput = '';
    session.replay.clear();
    session.scanner.reset();
    session.busy = false;
    session.autoTitle = undefined;
    session.exitCode = undefined;
    this.options.onOutput({ id, data: '', reset: true });
    this.spawnProcess(session);
    this.emitState();
  }

  close(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.clearTimers(session);
    this.killChild(session);
    this.sessions.delete(id);
    if (this.activeId === id) {
      const remaining = [...this.sessions.keys()];
      this.activeId = remaining.at(-1);
    }
    this.emitState();
  }

  closeAll(): void {
    if (this.sessions.size === 0) return;
    for (const session of this.sessions.values()) {
      this.clearTimers(session);
      this.killChild(session);
    }
    this.sessions.clear();
    this.activeId = undefined;
    this.emitState();
  }

  dispose(): void {
    this.disposed = true;
    if (this.busyPollTimer) {
      clearInterval(this.busyPollTimer);
      this.busyPollTimer = undefined;
    }
    for (const session of this.sessions.values()) {
      this.clearTimers(session);
      this.killChild(session);
    }
    this.sessions.clear();
    this.activeId = undefined;
  }

  private spawnProcess(session: ManagedTerminal): void {
    const generation = ++session.generation;
    const sh = defaultShell();
    const usePty = hasPython3();
    session.usesPty = usePty;
    session.running = true;
    session.busy = false;
    session.exitCode = undefined;

    const baseEnv = this.options.getEnv?.() ?? process.env;
    const env = buildCleanShellEnv(baseEnv, session.cols, session.rows);

    try {
      const child = usePty
        ? spawn('python3', ['-u', '-c', PYTHON_PTY_BRIDGE, sh.file, String(session.cols), String(session.rows)], {
            cwd: session.cwd,
            env,
            stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
            windowsHide: true,
          })
        : spawn(sh.file, sh.args, {
            cwd: session.cwd,
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          });

      session.child = child;
      session.resizePipe = usePty ? ((child.stdio[3] as Writable | null | undefined) ?? undefined) : undefined;

      child.stdout?.on('data', (chunk: Buffer) => {
        if (session.generation !== generation) return;
        this.appendOutput(session, chunk.toString('utf8'));
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (session.generation !== generation) return;
        this.appendOutput(session, chunk.toString('utf8'));
      });
      child.once('error', (error) => {
        if (session.generation !== generation) return;
        this.appendOutput(session, `\r\n[terminal error] ${error.message}\r\n`);
        this.flushOutput(session);
        session.running = false;
        session.busy = false;
        session.exitCode = 1;
        this.emitState();
      });
      child.once('exit', (code) => {
        if (session.generation !== generation || session.child !== child) return;
        session.running = false;
        session.busy = false;
        session.exitCode = code ?? 0;
        session.child = undefined;
        session.resizePipe = undefined;
        this.appendOutput(session, `\r\n[process exited with code ${String(code ?? 0)}]\r\n`);
        this.flushOutput(session);
        this.emitState();
      });
    } catch (error) {
      session.running = false;
      session.busy = false;
      session.exitCode = 1;
      const msg = error instanceof Error ? error.message : String(error);
      this.options.log?.(`terminal spawn failed: ${msg}`);
      this.appendOutput(session, `[terminal failed to start: ${msg}]\r\n`);
      this.flushOutput(session);
    }
  }

  private killChild(session: ManagedTerminal): void {
    session.generation += 1;
    const child = session.child;
    session.child = undefined;
    session.resizePipe = undefined;
    session.running = false;
    session.busy = false;
    if (!child) return;

    if (process.platform === 'win32' && typeof child.pid === 'number' && child.pid > 0) {
      try {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        const timer = setTimeout(() => {
          try {
            killer.kill();
          } catch {
            // ignore
          }
        }, 5_000);
        timer.unref?.();
        killer.once('exit', () => clearTimeout(timer));
        killer.once('error', () => clearTimeout(timer));
      } catch {
        // fallback below
      }
    }

    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  private clearTimers(session: ManagedTerminal): void {
    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = undefined;
    }
    if (session.busyTimer) {
      clearTimeout(session.busyTimer);
      session.busyTimer = undefined;
    }
  }

  private appendOutput(session: ManagedTerminal, data: string): void {
    if (!data || this.disposed) return;
    session.replay.append(data);
    session.lastActivityAt = Date.now();

    const scanChanges = session.scanner.scan(data);
    let stateChanged =
      scanChanges.detectedUrlChanged || scanChanges.altScreenChanged || scanChanges.bracketedPasteChanged;
    if (scanChanges.oscTitleChanged && session.scanner.oscTitle && !session.busy) {
      if (session.autoTitle !== session.scanner.oscTitle) {
        session.autoTitle = session.scanner.oscTitle;
        stateChanged = true;
      }
    }
    if (stateChanged) {
      this.emitState();
    }

    this.scheduleBusyCheck(session);

    // 5ms 前沿立即冲刷合包：空闲时立即下发保证击键零回显延迟，突发输出在 5ms 窗口内合并
    session.pendingOutput += data;
    const now = Date.now();
    if (!session.flushTimer && now - session.lastFlushAt >= OUTPUT_BATCH_MS) {
      this.flushOutput(session);
      return;
    }
    if (!session.flushTimer) {
      session.flushTimer = setTimeout(() => {
        session.flushTimer = undefined;
        this.flushOutput(session);
      }, OUTPUT_BATCH_MS);
      session.flushTimer.unref?.();
    }
  }

  private flushOutput(session: ManagedTerminal): void {
    if (this.disposed) return;
    const chunk = session.pendingOutput;
    if (!chunk) return;
    session.pendingOutput = '';
    session.lastFlushAt = Date.now();
    this.options.onOutput({ id: session.id, data: chunk });
  }

  private scheduleBusyCheck(session: ManagedTerminal): void {
    if (process.platform !== 'linux' || !session.running || !session.child?.pid) return;
    if (session.busyTimer) clearTimeout(session.busyTimer);
    const generation = session.generation;
    session.busyTimer = setTimeout(() => {
      session.busyTimer = undefined;
      void this.refreshBusyState(session, generation);
    }, BUSY_CHECK_DEBOUNCE_MS);
    session.busyTimer.unref?.();
  }

  private async refreshBusyState(session: ManagedTerminal, generation: number): Promise<void> {
    if (this.disposed || session.generation !== generation || !session.running || !session.child?.pid) return;
    const probe = await probeLinuxForegroundCommand(session.child.pid, session.usesPty);
    if (!probe || this.disposed || session.generation !== generation || !session.running) return;
    let changed = false;
    if (session.busy !== probe.busy) {
      session.busy = probe.busy;
      changed = true;
    }
    if (probe.commandTitle && session.autoTitle !== probe.commandTitle) {
      session.autoTitle = probe.commandTitle;
      changed = true;
    }
    if (changed) {
      this.emitState();
    }
  }

  private emitState(): void {
    if (this.disposed) return;
    this.options.onStateChange(this.getState());
  }
}
