/**
 * 多 Worktree 活跃开发端口聚合器（F7）：
 * - 汇总内置终端输出扫描探测到的全部本地开发服务器 URL；
 * - 关联 worktree 元数据（名称、分支、`HALO_PORT_OFFSET`）；
 * - 可选安全本地监听探测：
 *   - Linux / WSL2：零子进程直接读取 `/proc/net/tcp` 与 `/proc/net/tcp6`（状态 `0A` LISTEN）并匹配托管终端进程树 socket inode（绝不触碰 `/mnt/*`）；
 *   - macOS：`lsof -nP -a -p <pids> -iTCP -sTCP:LISTEN -F pcn`（`stdin: 'ignore'`，1500ms 超时 + `timer.unref?.()`）；
 *   - Windows：优雅降级为终端输出扫描与端口偏移关联；
 * - 按 `(port, worktreePath)` 去重，优先保留终端输出 URL（完整协议与路径），按 `worktreeName`、`port` 排序。
 */
import { spawn } from 'node:child_process';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { basename } from 'node:path';
import type { ActivePortEntry, PortsState } from '@harness-deck/shared';
import type { TerminalPortContext } from './EmbeddedTerminalManager.ts';
import { parseLocalUrlPort } from './terminalOutputScanner.ts';

const LSOF_TIMEOUT_MS = 1_500;
const MAX_PROC_DEPTH = 6;
const MAX_PROC_PIDS = 64;
const DEFAULT_POLL_INTERVAL_MS = 5_000;

export interface WorktreePortMetadata {
  readonly worktreePath: string;
  readonly worktreeName: string;
  readonly branch?: string;
  readonly portOffset?: number;
}

export type WorktreeMetadataResolver = (cwd: string) => WorktreePortMetadata | undefined;

export interface ListenerProbeHit {
  readonly pid: number;
  readonly port: number;
  readonly processName?: string;
  readonly terminalId?: string;
}

export interface ActivePortsAggregatorOptions {
  readonly getSessions: () => readonly TerminalPortContext[];
  readonly resolveWorktree?: WorktreeMetadataResolver;
  readonly onStateChange?: (state: PortsState) => void;
  /** 可选自定义监听探测（测试用）。省略时按当前平台使用 `/proc/net/tcp` 或 `lsof`。 */
  readonly probeListeners?: (sessions: readonly TerminalPortContext[]) => Promise<readonly ListenerProbeHit[]>;
  /** 可选时钟函数（测试用）。 */
  readonly now?: () => number;
}

/** 解析 Linux / WSL2 `/proc/net/tcp` 或 `/proc/net/tcp6` 中的 LISTEN（状态 `0A`）端口与 inode。 */
export function parseProcNetTcp(raw: string): readonly { port: number; inode: string }[] {
  const results: { port: number; inode: string }[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/u);
    if (parts.length < 10) continue;
    const localAddr = parts[1]!;
    const state = parts[3]!.toUpperCase();
    const inode = parts[9]!;
    if (state !== '0A') continue;
    if (!/^\d+$/u.test(inode) || inode === '0') continue;
    const colonIdx = localAddr.lastIndexOf(':');
    if (colonIdx < 0) continue;
    const portHex = localAddr.slice(colonIdx + 1);
    const port = Number.parseInt(portHex, 16);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) continue;
    const key = `${port}:${inode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ port, inode });
  }
  return results;
}

/** 解析 macOS `lsof -nP -iTCP -sTCP:LISTEN -F pcn` 输出。 */
export function parseLsofListenOutput(raw: string): readonly { pid: number; port: number; processName?: string }[] {
  const results: { pid: number; port: number; processName?: string }[] = [];
  const seen = new Set<string>();
  let currentPid = 0;
  let currentCmd: string | undefined;

  for (const line of raw.split(/\r?\n/u)) {
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === 'p') {
      const parsed = Number.parseInt(value, 10);
      currentPid = Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
      currentCmd = undefined;
    } else if (tag === 'c') {
      currentCmd = value.trim() || undefined;
    } else if (tag === 'n' && currentPid > 0) {
      const match = /:(\d{1,5})(?:\s|$)/u.exec(value);
      if (!match) continue;
      const port = Number.parseInt(match[1]!, 10);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) continue;
      const key = `${currentPid}:${port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        pid: currentPid,
        port,
        ...(currentCmd ? { processName: currentCmd } : {}),
      });
    }
  }
  return results;
}

async function collectDescendantPids(rootPid: number): Promise<number[]> {
  const visited = new Set<number>();
  const queue: { pid: number; depth: number }[] = [{ pid: rootPid, depth: 0 }];
  while (queue.length > 0 && visited.size < MAX_PROC_PIDS) {
    const item = queue.shift()!;
    if (visited.has(item.pid) || item.depth > MAX_PROC_DEPTH) continue;
    visited.add(item.pid);
    try {
      const childrenRaw = await readFile(`/proc/${item.pid}/task/${item.pid}/children`, 'utf8');
      for (const token of childrenRaw.trim().split(/\s+/u)) {
        const child = Number.parseInt(token, 10);
        if (Number.isInteger(child) && child > 0 && !visited.has(child)) {
          queue.push({ pid: child, depth: item.depth + 1 });
        }
      }
    } catch {
      // process exited or inaccessible
    }
  }
  return [...visited];
}

async function collectLinuxSocketInodes(pid: number): Promise<Set<string>> {
  const inodes = new Set<string>();
  let fds: string[];
  try {
    fds = await readdir(`/proc/${pid}/fd`);
  } catch {
    return inodes;
  }
  const CHUNK_SIZE = 16;
  for (let i = 0; i < fds.length; i += CHUNK_SIZE) {
    const chunk = fds.slice(i, i + CHUNK_SIZE);
    const results = await Promise.all(
      chunk.map((fd) => readlink(`/proc/${pid}/fd/${fd}`).catch(() => '')),
    );
    for (const target of results) {
      if (!target) continue;
      const m = /^socket:\[(\d+)\]$/u.exec(target);
      if (m) inodes.add(m[1]!);
    }
  }
  return inodes;
}

async function probeLinuxListeners(sessions: readonly TerminalPortContext[]): Promise<readonly ListenerProbeHit[]> {
  const withPid = sessions.filter((s) => s.pid !== undefined && Number.isInteger(s.pid) && s.pid > 0);
  if (withPid.length === 0) return [];

  const [tcpRaw, tcp6Raw] = await Promise.all([
    readFile('/proc/net/tcp', 'utf8').catch(() => ''),
    readFile('/proc/net/tcp6', 'utf8').catch(() => ''),
  ]);
  const listeners = [...parseProcNetTcp(tcpRaw), ...parseProcNetTcp(tcp6Raw)];
  if (listeners.length === 0) return [];

  const portByInode = new Map<string, number>();
  for (const entry of listeners) {
    portByInode.set(entry.inode, entry.port);
  }

  const hits: ListenerProbeHit[] = [];
  const seen = new Set<string>();
  for (const session of withPid) {
    const pids = await collectDescendantPids(session.pid!);
    for (const pid of pids) {
      const inodes = await collectLinuxSocketInodes(pid);
      if (inodes.size === 0) continue;
      let processName: string | undefined;
      for (const inode of inodes) {
        const port = portByInode.get(inode);
        if (port === undefined) continue;
        const key = `${session.id}:${port}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (processName === undefined) {
          const comm = await readFile(`/proc/${pid}/comm`, 'utf8').catch(() => '');
          processName = comm.trim() || undefined;
        }
        hits.push({
          pid,
          port,
          terminalId: session.id,
          ...(processName ? { processName } : {}),
        });
      }
    }
  }
  return hits;
}

function runQuietCommand(cmd: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve) => {
    let settled = false;
    let output = '';
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    let child;
    try {
      child = spawn(cmd, [...args], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      finish('');
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish('');
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      output += chunk;
    });
    child.on('error', () => finish(''));
    child.on('close', () => finish(output));
  });
}

async function probeDarwinListeners(sessions: readonly TerminalPortContext[]): Promise<readonly ListenerProbeHit[]> {
  const rootPidToSession = new Map<number, string>();
  for (const s of sessions) {
    if (s.pid !== undefined && Number.isInteger(s.pid) && s.pid > 0) {
      rootPidToSession.set(s.pid, s.id);
    }
  }
  if (rootPidToSession.size === 0) return [];

  // 枚举托管终端 shell 的全部子孙进程（dev server 通常作为子进程监听端口）
  const pidToSession = new Map<number, string>(rootPidToSession);
  const psRaw = await runQuietCommand('ps', ['-Ao', 'pid=,ppid='], LSOF_TIMEOUT_MS);
  if (psRaw) {
    const childrenByParent = new Map<number, number[]>();
    for (const line of psRaw.split(/\r?\n/u)) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/u.exec(line);
      if (!match) continue;
      const pid = Number.parseInt(match[1]!, 10);
      const ppid = Number.parseInt(match[2]!, 10);
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue;
      let list = childrenByParent.get(ppid);
      if (!list) {
        list = [];
        childrenByParent.set(ppid, list);
      }
      list.push(pid);
    }
    for (const [rootPid, sessionId] of rootPidToSession) {
      const queue: { pid: number; depth: number }[] = [{ pid: rootPid, depth: 0 }];
      let visitedCount = 0;
      while (queue.length > 0 && visitedCount < MAX_PROC_PIDS) {
        const cur = queue.shift()!;
        visitedCount += 1;
        if (cur.depth >= MAX_PROC_DEPTH) continue;
        for (const childPid of childrenByParent.get(cur.pid) ?? []) {
          if (!pidToSession.has(childPid)) {
            pidToSession.set(childPid, sessionId);
            queue.push({ pid: childPid, depth: cur.depth + 1 });
          }
        }
      }
    }
  }

  const pidArg = [...pidToSession.keys()].join(',');
  const raw = await runQuietCommand(
    'lsof',
    ['-nP', '-a', '-p', pidArg, '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'],
    LSOF_TIMEOUT_MS,
  );

  if (!raw) return [];
  return parseLsofListenOutput(raw).map((hit) => ({
    ...hit,
    ...(pidToSession.has(hit.pid) ? { terminalId: pidToSession.get(hit.pid)! } : {}),
  }));
}

async function defaultProbeListeners(sessions: readonly TerminalPortContext[]): Promise<readonly ListenerProbeHit[]> {
  if (process.platform === 'linux') {
    return probeLinuxListeners(sessions);
  }
  if (process.platform === 'darwin') {
    return probeDarwinListeners(sessions);
  }
  // Windows：优雅降级为终端输出扫描与端口偏移关联
  return [];
}

function buildEntrySignature(items: readonly ActivePortEntry[]): string {
  return JSON.stringify(
    items.map((item) => [
      item.worktreePath,
      item.port,
      item.url,
      item.protocol,
      item.host,
      item.worktreeName,
      item.branch ?? '',
      item.terminalId ?? '',
      item.terminalTitle ?? '',
      item.pid ?? 0,
      item.processName ?? '',
      item.source,
      item.portOffset ?? -1,
    ]),
  );
}

export class ActivePortsAggregator {
  private readonly probe: (sessions: readonly TerminalPortContext[]) => Promise<readonly ListenerProbeHit[]>;
  private readonly now: () => number;
  private readonly firstSeenAt = new Map<string, number>();
  private state: PortsState = { items: [], updatedAt: 0 };
  private lastSignature = '[]';
  private pollTimer?: ReturnType<typeof setInterval>;
  private pollingInFlight = false;
  private refreshPromise?: Promise<PortsState>;
  private disposed = false;

  constructor(private readonly options: ActivePortsAggregatorOptions) {
    this.probe = options.probeListeners ?? defaultProbeListeners;
    this.now = options.now ?? (() => Date.now());
  }

  getState(): PortsState {
    return this.state;
  }

  refresh(): Promise<PortsState> {
    if (this.disposed) return Promise.resolve(this.state);
    if (this.pollingInFlight && this.refreshPromise) {
      return this.refreshPromise;
    }
    this.pollingInFlight = true;
    const promise = this.doRefresh().finally(() => {
      this.pollingInFlight = false;
      if (this.refreshPromise === promise) {
        this.refreshPromise = undefined;
      }
    });
    this.refreshPromise = promise;
    return promise;
  }

  private async doRefresh(): Promise<PortsState> {
    if (this.disposed) return this.state;
    const sessions = this.options.getSessions();
    if (sessions.length === 0) {
      const timestamp = this.now();
      this.firstSeenAt.clear();
      this.state = { items: [], updatedAt: timestamp };
      if (this.lastSignature !== '[]') {
        this.lastSignature = '[]';
        this.options.onStateChange?.(this.state);
      }
      return this.state;
    }
    const probeHits = await this.probe(sessions).catch(() => [] as readonly ListenerProbeHit[]);
    if (this.disposed) return this.state;

    const timestamp = this.now();
    const sessionById = new Map<string, TerminalPortContext>();
    const sessionByPid = new Map<number, TerminalPortContext>();
    for (const s of sessions) {
      sessionById.set(s.id, s);
      if (s.pid !== undefined) sessionByPid.set(s.pid, s);
    }

    const resolveMeta = (cwd: string): WorktreePortMetadata => {
      const resolved = this.options.resolveWorktree?.(cwd);
      if (resolved) return resolved;
      return {
        worktreePath: cwd,
        worktreeName: basename(cwd) || cwd,
      };
    };

    const merged = new Map<string, ActivePortEntry>();
    const upsert = (entry: Omit<ActivePortEntry, 'detectedAt'>) => {
      const key = `${entry.worktreePath}\0${entry.port}`;
      const detectedAt = this.firstSeenAt.get(key) ?? timestamp;
      this.firstSeenAt.set(key, detectedAt);

      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, { ...entry, detectedAt });
        return;
      }

      // 优先保留终端扫描提取的 URL（完整协议与路径），并补全缺失的进程/终端元数据
      const preferNewUrl = entry.source === 'terminal-scan' && existing.source !== 'terminal-scan';
      const url = preferNewUrl ? entry.url : existing.url;
      const protocol = preferNewUrl ? entry.protocol : existing.protocol;
      const host = preferNewUrl ? entry.host : existing.host;
      const source = preferNewUrl ? entry.source : existing.source;
      const branch = existing.branch ?? entry.branch;
      const terminalId = existing.terminalId ?? entry.terminalId;
      const terminalTitle = existing.terminalTitle ?? entry.terminalTitle;
      const pid = existing.pid ?? entry.pid;
      const processName = existing.processName ?? entry.processName;
      const portOffset = existing.portOffset ?? entry.portOffset;

      merged.set(key, {
        port: entry.port,
        url,
        protocol,
        host,
        worktreePath: entry.worktreePath,
        worktreeName: existing.worktreeName || entry.worktreeName,
        ...(branch ? { branch } : {}),
        ...(terminalId ? { terminalId } : {}),
        ...(terminalTitle ? { terminalTitle } : {}),
        ...(pid !== undefined ? { pid } : {}),
        ...(processName ? { processName } : {}),
        source,
        ...(portOffset !== undefined ? { portOffset } : {}),
        detectedAt: existing.detectedAt,
      });
    };

    // 1. 终端输出扫描 URL
    for (const session of sessions) {
      const meta = resolveMeta(session.cwd);
      for (const rawUrl of session.detectedUrls) {
        const parsed = parseLocalUrlPort(rawUrl);
        if (!parsed) continue;
        upsert({
          port: parsed.port,
          url: parsed.url,
          protocol: parsed.url.startsWith('https://') ? 'https' : 'http',
          host: parsed.host,
          worktreePath: meta.worktreePath,
          worktreeName: meta.worktreeName,
          ...(meta.branch ? { branch: meta.branch } : {}),
          terminalId: session.id,
          terminalTitle: session.title,
          ...(session.pid !== undefined ? { pid: session.pid } : {}),
          source: 'terminal-scan',
          ...(meta.portOffset !== undefined ? { portOffset: meta.portOffset } : {}),
        });
      }
    }

    // 2. 安全本地监听探测结果
    for (const hit of probeHits) {
      const session =
        (hit.terminalId ? sessionById.get(hit.terminalId) : undefined) ?? sessionByPid.get(hit.pid);
      if (!session) continue;
      const meta = resolveMeta(session.cwd);
      upsert({
        port: hit.port,
        url: `http://localhost:${hit.port}`,
        protocol: 'http',
        host: 'localhost',
        worktreePath: meta.worktreePath,
        worktreeName: meta.worktreeName,
        ...(meta.branch ? { branch: meta.branch } : {}),
        terminalId: session.id,
        terminalTitle: session.title,
        pid: hit.pid,
        ...(hit.processName ? { processName: hit.processName } : {}),
        source: 'listener-probe',
        ...(meta.portOffset !== undefined ? { portOffset: meta.portOffset } : {}),
      });
    }

    // 清理已下线端口的首次发现时间戳缓存
    for (const key of this.firstSeenAt.keys()) {
      if (!merged.has(key)) this.firstSeenAt.delete(key);
    }

    const items = [...merged.values()].sort(
      (a, b) =>
        a.worktreeName.localeCompare(b.worktreeName) ||
        a.worktreePath.localeCompare(b.worktreePath) ||
        a.port - b.port,
    );

    const nextSignature = buildEntrySignature(items);
    this.state = { items, updatedAt: timestamp };
    if (nextSignature !== this.lastSignature) {
      this.lastSignature = nextSignature;
      this.options.onStateChange?.(this.state);
    }
    return this.state;
  }

  startPolling(intervalMs: number = DEFAULT_POLL_INTERVAL_MS): void {
    if (this.disposed || this.pollTimer) return;
    const interval = Math.max(500, intervalMs);
    this.pollTimer = setInterval(() => {
      if (this.disposed || this.pollingInFlight) return;
      if (this.options.getSessions().length === 0 && this.state.items.length === 0) return;
      void this.refresh();
    }, interval);
    this.pollTimer.unref?.();
  }

  stopPolling(): void {
    if (!this.pollTimer) return;
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.stopPolling();
  }
}
