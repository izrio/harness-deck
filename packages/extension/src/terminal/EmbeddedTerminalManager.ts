/**
 * 跨平台内置终端会话管理器（对齐 Kettu `terminal-host` 架构）：
 * - 通过 `ptyTransport` 自动按优先级选择真 PTY：`node-pty`（含 VS Code 自带原生模块）->
 *   Windows 原生 ConPTY 桥接（`CreatePseudoConsole`）-> Unix Python3 真 PTY（开启 `IUTF8` 与 `VERASE=\x7f`）->
 *   带本地规范行编辑缓冲的管道兜底；全平台退格/方向键/缩放/色彩/TUI 完整可用；
 * - 集成 `TerminalDsrResponder`：在前端 xterm 尚未附着时自动应答 `\x1b[6n` / `\x1b[?6n` / `\x1b[5n`，
 *   避免 PowerShell PSReadLine / Starship / Oh-My-Zsh 启动卡顿；
 * - 512KB UTF-8 安全环形回放缓冲 + 5ms 前沿立即冲刷批处理（空闲零回显延迟，突发输出自动合包）；
 * - 实时输出流扫描（OSC 0/2 窗口标题、DECSET `?2004`/`?1049`、本地 dev-server URL 自动探测）；
 * - Linux `/proc` 零子进程前台命令探测（`busy` 忙态与 `autoTitle` 自动标题），支持手动重命名与批量关闭。
 */
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { TerminalSessionView, TerminalState } from '@harness-deck/shared';
import {
  spawnPtyProcess,
  type PtyHandle,
  type PtyProviderKind,
} from './ptyTransport.ts';
import { TerminalDsrResponder } from './terminalDsr.ts';
import {
  DEFAULT_REPLAY_MAX_BYTES,
  formatCommandTitle,
  TerminalOutputScanner,
  TerminalReplayBuffer,
} from './terminalOutputScanner.ts';
import { TerminalScrollbackStore, type ScrollbackIndexEntry } from './scrollbackStore.ts';

const MAX_TERMINALS = 12;
const OUTPUT_BATCH_MS = 5;
const BUSY_CHECK_DEBOUNCE_MS = 160;
const BUSY_POLL_INTERVAL_MS = 1_500;
export const RESTORED_SCROLLBACK_BANNER = '\r\n\x1b[2m── Restored scrollback ──\x1b[0m\r\n';

/** 清理宿主 Electron 环境变量，保持终端子进程环境干净。 */
function buildCleanShellEnv(baseEnv: NodeJS.ProcessEnv, cols: number, rows: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.toUpperCase().startsWith('ELECTRON_')) continue;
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
  rootPid: number,
  provider: PtyProviderKind,
): Promise<{ readonly busy: boolean; readonly commandTitle?: string } | undefined> {
  if (process.platform !== 'linux' || !Number.isInteger(rootPid) || rootPid <= 0) return undefined;
  try {
    let shellPid = rootPid;
    if (provider === 'python-pty') {
      const childrenRaw = await readFile(`/proc/${rootPid}/task/${rootPid}/children`, 'utf8').catch(() => '');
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
  frontendAttached: boolean;
  readonly replay: TerminalReplayBuffer;
  readonly scanner: TerminalOutputScanner;
  readonly dsr: TerminalDsrResponder;
  pty?: PtyHandle;
  pendingOutput: string;
  lastFlushAt: number;
  flushTimer?: ReturnType<typeof setTimeout>;
  busyTimer?: ReturnType<typeof setTimeout>;
}

export interface TerminalPortContext {
  readonly id: string;
  readonly title: string;
  readonly cwd: string;
  readonly pid?: number;
  readonly detectedUrls: readonly string[];
  readonly busy: boolean;
  readonly autoTitle?: string;
}

export interface EmbeddedTerminalManagerOptions {
  readonly onStateChange: (state: TerminalState) => void;
  readonly onOutput: (event: { readonly id: string; readonly data: string; readonly reset?: boolean }) => void;
  /** 当任意终端新探测到本地 URL 时触发，便于活跃端口聚合器即时刷新。 */
  readonly onUrlsChanged?: (context: readonly TerminalPortContext[]) => void;
  readonly getEnv?: () => NodeJS.ProcessEnv;
  /** 按工作目录注入额外环境变量（例如 worktree `HALO_PORT_OFFSET` / `HALO_ROOT_PATH`）。 */
  readonly envProvider?: (cwd: string) => Record<string, string>;
  readonly storageRoot?: string;
  /** 滚动缓冲持久化防抖时长（毫秒），默认 2000ms。 */
  readonly scrollbackDebounceMs?: number;
  readonly appRoot?: string;
  readonly log?: (line: string) => void;
  /** 仅测试用：强制指定 PTY 传输层实现。 */
  readonly forceProvider?: PtyProviderKind;
}

export class EmbeddedTerminalManager {
  private readonly sessions = new Map<string, ManagedTerminal>();
  private readonly scrollbackStore?: TerminalScrollbackStore;
  private activeId?: string;
  private seq = 0;
  private disposed = false;
  private busyPollTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: EmbeddedTerminalManagerOptions) {
    if (options.storageRoot) {
      this.scrollbackStore = new TerminalScrollbackStore({
        storageRoot: options.storageRoot,
        ...(options.scrollbackDebounceMs !== undefined ? { debounceMs: options.scrollbackDebounceMs } : {}),
        ...(options.log ? { log: options.log } : {}),
      });
      void this.scrollbackStore.prune().catch((err) => {
        this.options.log?.(`scrollback prune failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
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

  /** 为 `ActivePortsAggregator` 提供只读终端会话上下文。 */
  getSessionPortContext(): readonly TerminalPortContext[] {
    const result: TerminalPortContext[] = [];
    for (const s of this.sessions.values()) {
      result.push({
        id: s.id,
        title: s.customTitle || s.autoTitle || s.defaultTitle,
        cwd: s.cwd,
        ...(s.pty?.pid ? { pid: s.pty.pid } : {}),
        detectedUrls: s.scanner.getDetectedUrls(),
        busy: s.busy,
        ...(s.autoTitle ? { autoTitle: s.autoTitle } : {}),
      });
    }
    return result;
  }

  /** 列出磁盘上已持久化的终端滚动缓冲元数据。 */
  async listPersistedSessions(): Promise<readonly ScrollbackIndexEntry[]> {
    return this.scrollbackStore?.listPersisted() ?? [];
  }

  /** 立即冲刷所有待落盘的滚动缓冲快照。 */
  async flushScrollback(): Promise<void> {
    await this.scrollbackStore?.flushAll();
  }

  create(params: {
    readonly cwd: string;
    readonly title?: string;
    readonly cols?: number;
    readonly rows?: number;
    readonly restoreFromId?: string;
  }): TerminalSessionView {
    this.ensureCapacity();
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
      frontendAttached: false,
      replay: new TerminalReplayBuffer(DEFAULT_REPLAY_MAX_BYTES),
      scanner: new TerminalOutputScanner(),
      dsr: new TerminalDsrResponder(),
      pendingOutput: '',
      lastFlushAt: 0,
    };
    this.sessions.set(id, session);
    this.activeId = id;
    if (params.restoreFromId && this.scrollbackStore) {
      void this.applyRestoredScrollback(session, params.restoreFromId);
    }
    this.spawnProcess(session);
    this.emitState();
    return this.getState().sessions.find((s) => s.id === id)!;
  }

  /** 从磁盘滚动缓冲恢复会话（优先沿用原会话 ID，若已存在则创建新会话）。 */
  async restorePersistedSession(id: string): Promise<TerminalSessionView | undefined> {
    if (!this.scrollbackStore || this.disposed) return undefined;
    const [entries, restored] = await Promise.all([
      this.scrollbackStore.listPersisted(),
      this.scrollbackStore.read(id),
    ]);
    const meta = entries.find((e) => e.id === id);
    if (!meta && restored === undefined) return undefined;
    if (this.disposed) return undefined;

    this.ensureCapacity();
    let targetId = id;
    if (this.sessions.has(targetId)) {
      this.seq += 1;
      targetId = `term-${this.seq}`;
    } else {
      const m = /^term-(\d+)$/u.exec(targetId);
      if (m) this.seq = Math.max(this.seq, Number(m[1]));
    }

    const cwd = meta?.cwd || process.cwd();
    const title = meta?.title?.trim() || `${basename(cwd) || 'shell'} #${this.seq || 1}`;
    const session: ManagedTerminal = {
      id: targetId,
      defaultTitle: title,
      ...(meta?.title?.trim() ? { customTitle: meta.title.trim() } : {}),
      cwd,
      createdAt: Date.now(),
      cols: 80,
      rows: 24,
      running: false,
      busy: false,
      generation: 0,
      frontendAttached: false,
      replay: new TerminalReplayBuffer(DEFAULT_REPLAY_MAX_BYTES),
      scanner: new TerminalOutputScanner(),
      dsr: new TerminalDsrResponder(),
      pendingOutput: '',
      lastFlushAt: 0,
    };
    this.sessions.set(targetId, session);
    this.activeId = targetId;

    if (restored && restored.length > 0) {
      const bannered = `${RESTORED_SCROLLBACK_BANNER}${restored}`;
      session.replay.append(bannered);
      this.options.onOutput({ id: targetId, data: bannered, reset: true });
    }

    this.spawnProcess(session);
    this.emitState();
    return this.getState().sessions.find((s) => s.id === targetId);
  }

  select(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.frontendAttached = true;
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
    if (!session || !session.running || !session.pty) return;
    session.frontendAttached = true;
    session.pty.write(data);
    if (data.includes('\r') || data.includes('\n') || data.includes('\x03') || data.includes('\x04')) {
      this.scheduleBusyCheck(session);
    }
  }

  resize(id: string, cols: number, rows: number): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.frontendAttached = true;
    const nextCols = Math.max(20, Math.min(400, Math.round(cols)));
    const nextRows = Math.max(5, Math.min(200, Math.round(rows)));
    if (nextCols === session.cols && nextRows === session.rows) return;
    session.cols = nextCols;
    session.rows = nextRows;
    session.pty?.resize(session.cols, session.rows);
  }

  clear(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.clearTimers(session);
    session.pendingOutput = '';
    session.replay.clear();
    void this.scrollbackStore?.clear(id).catch((err) => {
      this.options.log?.(`scrollback clear failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
    });
    this.options.onOutput({ id, data: '', reset: true });
  }

  restart(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.killPty(session);
    this.clearTimers(session);
    session.pendingOutput = '';
    session.replay.clear();
    session.scanner.reset();
    session.dsr.reset();
    session.busy = false;
    session.autoTitle = undefined;
    session.exitCode = undefined;
    void this.scrollbackStore?.clear(id).catch((err) => {
      this.options.log?.(`scrollback clear failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
    });
    this.options.onOutput({ id, data: '', reset: true });
    this.spawnProcess(session);
    this.emitState();
  }

  close(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.clearTimers(session);
    this.killPty(session);
    this.sessions.delete(id);
    void this.scrollbackStore?.delete(id).catch((err) => {
      this.options.log?.(`scrollback delete failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
    });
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
      this.killPty(session);
      void this.scrollbackStore?.delete(session.id).catch((err) => {
        this.options.log?.(`scrollback delete failed for ${session.id}: ${err instanceof Error ? err.message : String(err)}`);
      });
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
      this.killPty(session);
    }
    if (this.scrollbackStore) {
      void this.scrollbackStore.flushAll().finally(() => {
        this.scrollbackStore?.dispose();
      });
    }
    this.sessions.clear();
    this.activeId = undefined;
  }

  private ensureCapacity(): void {
    if (this.sessions.size < MAX_TERMINALS) return;
    const oldest =
      [...this.sessions.values()].find((s) => !s.running) ??
      [...this.sessions.values()].find((s) => !s.busy) ??
      [...this.sessions.values()][0];
    if (oldest) this.close(oldest.id);
  }

  private async applyRestoredScrollback(session: ManagedTerminal, restoreFromId: string): Promise<void> {
    if (!this.scrollbackStore || this.disposed) return;
    try {
      const restored = await this.scrollbackStore.read(restoreFromId);
      if (!restored || this.disposed || !this.sessions.has(session.id)) return;
      const current = session.replay.snapshot();
      const separator = current && !restored.endsWith('\n') && !restored.endsWith('\r') ? '\r\n' : '';
      const combined = `${RESTORED_SCROLLBACK_BANNER}${restored}${separator}${current}`;
      session.replay.clear();
      session.replay.append(combined);
      this.options.onOutput({ id: session.id, data: combined, reset: true });
    } catch (err) {
      this.options.log?.(`terminal scrollback restore failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private spawnProcess(session: ManagedTerminal): void {
    const generation = ++session.generation;
    session.running = true;
    session.busy = false;
    session.exitCode = undefined;
    session.dsr.reset();

    const baseEnv = this.options.getEnv?.() ?? process.env;
    const extraEnv = this.options.envProvider?.(session.cwd);
    const mergedEnv = extraEnv ? { ...baseEnv, ...extraEnv } : baseEnv;
    const env = buildCleanShellEnv(mergedEnv, session.cols, session.rows);

    try {
      const pty = spawnPtyProcess({
        cwd: session.cwd,
        cols: session.cols,
        rows: session.rows,
        env,
        ...(this.options.appRoot ? { appRoot: this.options.appRoot } : {}),
        ...(this.options.storageRoot ? { storageRoot: this.options.storageRoot } : {}),
        ...(this.options.log ? { log: this.options.log } : {}),
        ...(this.options.forceProvider ? { forceProvider: this.options.forceProvider } : {}),
      });
      session.pty = pty;

      pty.onData((chunk) => {
        if (session.generation !== generation) return;
        const dsrReplies = session.dsr.scan(chunk, session.rows, session.cols);
        if (dsrReplies.length > 0 && !session.frontendAttached && pty.usesPty && session.running) {
          pty.write(dsrReplies.join(''));
        }
        this.appendOutput(session, chunk);
      });
      pty.onError((error) => {
        if (session.generation !== generation) return;
        this.appendOutput(session, `\r\n[terminal error] ${error.message}\r\n`);
        this.flushOutput(session);
        session.running = false;
        session.busy = false;
        session.exitCode = 1;
        this.scheduleAndFlushScrollback(session);
        this.emitState();
      });
      pty.onExit((code) => {
        if (session.generation !== generation || session.pty !== pty) return;
        session.running = false;
        session.busy = false;
        session.exitCode = code ?? 0;
        session.pty = undefined;
        this.appendOutput(session, `\r\n[process exited with code ${String(code ?? 0)}]\r\n`);
        this.flushOutput(session);
        this.scheduleAndFlushScrollback(session);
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

  private killPty(session: ManagedTerminal): void {
    session.generation += 1;
    const pty = session.pty;
    session.pty = undefined;
    session.running = false;
    session.busy = false;
    if (!pty) return;
    pty.kill();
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
    if (scanChanges.detectedUrlChanged && this.options.onUrlsChanged) {
      this.options.onUrlsChanged(this.getSessionPortContext());
    }

    if (this.scrollbackStore) {
      this.scrollbackStore.schedule(
        session.id,
        { title: session.customTitle || session.autoTitle || session.defaultTitle, cwd: session.cwd },
        () => session.replay.snapshot(),
      );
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
    if (process.platform !== 'linux' || !session.running || !session.pty?.pid) return;
    if (session.busyTimer) clearTimeout(session.busyTimer);
    const generation = session.generation;
    session.busyTimer = setTimeout(() => {
      session.busyTimer = undefined;
      void this.refreshBusyState(session, generation);
    }, BUSY_CHECK_DEBOUNCE_MS);
    session.busyTimer.unref?.();
  }

  private async refreshBusyState(session: ManagedTerminal, generation: number): Promise<void> {
    if (this.disposed || session.generation !== generation || !session.running || !session.pty?.pid) return;
    const probe = await probeLinuxForegroundCommand(session.pty.pid, session.pty.provider);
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

  private scheduleAndFlushScrollback(session: ManagedTerminal): void {
    if (!this.scrollbackStore) return;
    this.scrollbackStore.schedule(
      session.id,
      { title: session.customTitle || session.autoTitle || session.defaultTitle, cwd: session.cwd },
      () => session.replay.snapshot(),
    );
    void this.scrollbackStore.flush(session.id).catch((err) => {
      this.options.log?.(`scrollback flush failed for ${session.id}: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private emitState(): void {
    if (this.disposed) return;
    this.options.onStateChange(this.getState());
  }
}
