/**
 * 项目与 Worktree 配置管理：
 * - 维护最近使用的项目列表（保存在 globalState）
 * - 读写每个项目新建 Worktree 时复制的文件、准备命令与验收命令（保存在 harnessDeck.projects）
 * - 创建 git worktree、复制文件并执行准备命令
 */
import { execFile, spawn } from 'node:child_process';
import { cp, lstat, mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  ProjectsState,
  RecentProject,
  WorktreeDefaultTabSpec,
  WorktreeProjectConfig,
  WorktreeStartupPolicy,
} from '@harness-deck/shared';
import { processEnvWithProxy } from '../backend/host.ts';
import type { KeyValueStore } from '../host/HostPlatform.ts';
import { LineSplitter, stopRuntime, trackChild } from '../runtime/launch.ts';
import { normalizeDefaultTabs } from './worktreeConfigParser.ts';

const execFileAsync = promisify(execFile);

const MAX_RECENT_PROJECTS = 20;
const WINDOWS_DRIVE_RE = /^([a-zA-Z]):(?:([\\/])(.*))?$/u;
const UNC_PATH_RE = /^\\\\([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*))?$/u;

function normalizeSegments(rest: string): string[] {
  const out: string[] = [];
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(seg);
  }
  return out;
}

function isWindowsStylePath(pathValue: string): boolean {
  return WINDOWS_DRIVE_RE.test(pathValue) || pathValue.startsWith('\\\\');
}

function splitPathParts(pathValue: string): string[] {
  return pathValue.split(/[\\/]+/u).filter(Boolean);
}

/** 跨平台提取路径最后一段目录名（兼容 `/` 与 `\`）。 */
export function projectBaseName(pathValue: string): string {
  const parts = splitPathParts(pathValue);
  return parts[parts.length - 1] ?? pathValue;
}

/** 跨平台安全地归一化项目路径：去除尾部多余斜杠与 `.` / `..`，统一 Windows 盘符大小写与分隔符。 */
export function normalizeProjectPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  const unc = UNC_PATH_RE.exec(trimmed);
  if (unc) {
    const server = unc[1]!;
    const share = unc[2]!;
    const normRest = normalizeSegments((unc[3] ?? '').replace(/\\/gu, '/'));
    return normRest.length > 0 ? `\\\\${server}\\${share}\\${normRest.join('\\')}` : `\\\\${server}\\${share}`;
  }

  const drive = WINDOWS_DRIVE_RE.exec(trimmed);
  if (drive) {
    const letter = drive[1]!.toUpperCase();
    const normRest = normalizeSegments((drive[3] ?? '').replace(/\\/gu, '/'));
    return normRest.length > 0 ? `${letter}:\\${normRest.join('\\')}` : `${letter}:\\`;
  }

  if (trimmed.startsWith('/')) {
    const normalized = posix.normalize(trimmed.replace(/\\/gu, '/'));
    return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  }

  const normalized = posix.normalize(trimmed.replace(/\\/gu, '/'));
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

/** 判断 candidatePath 是否等于 projectRoot 或位于其子目录下（不误匹配 worktree 兄弟目录）。 */
export function isPathInsideProject(projectRoot: string, candidatePath: string): boolean {
  const root = normalizeProjectPath(projectRoot);
  const candidate = normalizeProjectPath(candidatePath);
  if (!root || !candidate) return false;

  const caseInsensitive = process.platform === 'win32' || isWindowsStylePath(root) || isWindowsStylePath(candidate);
  const normRoot = caseInsensitive ? root.toLowerCase() : root;
  const normCand = caseInsensitive ? candidate.toLowerCase() : candidate;

  if (normRoot === normCand) return true;
  if (normRoot === '/') return normCand.startsWith('/');
  if (normRoot.endsWith('\\') || normRoot.endsWith('/')) {
    return normCand.startsWith(normRoot);
  }
  return normCand.startsWith(`${normRoot}/`) || normCand.startsWith(`${normRoot}\\`);
}

/** 从已知项目集合中找出包含 candidatePath 的最具体（最长前缀）父项目路径。 */
export function resolveEnclosingProjectPath(
  candidatePath: string,
  knownProjectPaths: Iterable<string>,
): string | undefined {
  const candidate = normalizeProjectPath(candidatePath);
  if (!candidate) return undefined;

  let best: string | undefined;
  for (const rawKnown of knownProjectPaths) {
    const known = normalizeProjectPath(rawKnown);
    if (!known) continue;
    if (!isPathInsideProject(known, candidate)) continue;
    if (!best || known.length > best.length) {
      best = known;
    }
  }
  return best;
}

/** 对重名项目自动补充父级目录名进行消歧，无重名时保持原名不变。 */
export function disambiguateProjectNames(
  entries: readonly { readonly projectPath: string; readonly baseName: string }[],
): Map<string, string> {
  const countByName = new Map<string, number>();
  for (const entry of entries) {
    countByName.set(entry.baseName, (countByName.get(entry.baseName) ?? 0) + 1);
  }

  const preliminary = new Map<string, string>();
  const candidateCount = new Map<string, number>();

  for (const entry of entries) {
    const isDuplicate = (countByName.get(entry.baseName) ?? 0) > 1;
    if (!isDuplicate) {
      preliminary.set(entry.projectPath, entry.baseName);
      continue;
    }
    const parts = splitPathParts(normalizeProjectPath(entry.projectPath));
    const parent = parts.length >= 2 ? parts[parts.length - 2] : undefined;
    const candidate = parent ? `${parent}/${entry.baseName}` : entry.projectPath;
    preliminary.set(entry.projectPath, candidate);
    candidateCount.set(candidate, (candidateCount.get(candidate) ?? 0) + 1);
  }

  const result = new Map<string, string>();
  for (const entry of entries) {
    const candidate = preliminary.get(entry.projectPath) ?? entry.baseName;
    if ((countByName.get(entry.baseName) ?? 0) > 1 && (candidateCount.get(candidate) ?? 0) > 1) {
      result.set(entry.projectPath, entry.projectPath);
    } else {
      result.set(entry.projectPath, candidate);
    }
  }
  return result;
}

export const WORKTREE_PORT_OFFSETS_KEY = 'harnessDeck.worktreePortOffsets';
export const DEFAULT_PORT_OFFSET_STEP = 100;

export const EMPTY_WORKTREE_CONFIG: WorktreeProjectConfig = {
  copyFiles: [],
  setupCommands: [],
  verifyCommands: [],
};

function parseStartupPolicy(raw: unknown): WorktreeStartupPolicy | undefined {
  return raw === 'wait-for-setup' || raw === 'parallel' ? raw : undefined;
}

function parsePortOffsetStep(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && Number.isInteger(raw) && raw >= 1 ? raw : undefined;
}

/** 归一化字符串列表：去空白、去重、保序。 */
export function cleanStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** 从配置中解析所有项目的 Worktree 设置。 */
export function parseProjectConfigs(raw: unknown): Record<string, WorktreeProjectConfig> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, WorktreeProjectConfig> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const projectPath = normalizeProjectPath(key);
    if (!projectPath || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const obj = value as Record<string, unknown>;
    const existing = result[projectPath];
    const archiveCommands = cleanStringList([
      ...(existing?.archiveCommands ?? []),
      ...(Array.isArray(obj.archiveCommands) ? obj.archiveCommands : []),
    ]);
    const setupAgentStartupPolicy =
      parseStartupPolicy(obj.setupAgentStartupPolicy) ?? existing?.setupAgentStartupPolicy;
    const portOffsetStep = parsePortOffsetStep(obj.portOffsetStep) ?? existing?.portOffsetStep;
    const defaultTabs: WorktreeDefaultTabSpec[] | undefined =
      normalizeDefaultTabs(obj.defaultTabs) ?? (existing?.defaultTabs ? [...existing.defaultTabs] : undefined);
    result[projectPath] = {
      copyFiles: cleanStringList([...(existing?.copyFiles ?? []), ...(Array.isArray(obj.copyFiles) ? obj.copyFiles : [])]),
      setupCommands: cleanStringList([...(existing?.setupCommands ?? []), ...(Array.isArray(obj.setupCommands) ? obj.setupCommands : [])]),
      verifyCommands: cleanStringList([...(existing?.verifyCommands ?? []), ...(Array.isArray(obj.verifyCommands) ? obj.verifyCommands : [])]),
      ...(archiveCommands.length > 0 ? { archiveCommands } : {}),
      ...(setupAgentStartupPolicy ? { setupAgentStartupPolicy } : {}),
      ...(defaultTabs && defaultTabs.length > 0 ? { defaultTabs } : {}),
      ...(portOffsetStep !== undefined ? { portOffsetStep } : {}),
    };
  }
  return result;
}

/** 解析 globalState 里的最近项目列表。 */
export function parseRecentProjects(raw: unknown): RecentProject[] {
  if (!Array.isArray(raw)) return [];
  const byPath = new Map<string, RecentProject>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<RecentProject>;
    if (typeof rec.path !== 'string' || !rec.path.trim()) continue;
    const projectPath = normalizeProjectPath(rec.path);
    if (!projectPath) continue;
    const lastOpenedAt = typeof rec.lastOpenedAt === 'number' && Number.isFinite(rec.lastOpenedAt) ? rec.lastOpenedAt : 0;
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : projectBaseName(projectPath);
    const prev = byPath.get(projectPath);
    if (!prev || lastOpenedAt > prev.lastOpenedAt) {
      byPath.set(projectPath, { path: projectPath, name, lastOpenedAt });
    }
  }
  return [...byPath.values()].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt).slice(0, MAX_RECENT_PROJECTS);
}

/** 记录或置顶一个最近使用的项目。 */
export function recordRecentProject(existing: readonly RecentProject[], projectPath: string, now = Date.now()): RecentProject[] {
  const normalized = normalizeProjectPath(projectPath);
  if (!normalized) return [...existing];
  const filtered = existing
    .map((p) => ({ ...p, path: normalizeProjectPath(p.path) }))
    .filter((p) => p.path && p.path !== normalized);
  const next: RecentProject = {
    path: normalized,
    name: projectBaseName(normalized) || normalized,
    lastOpenedAt: now,
  };
  return [next, ...filtered].slice(0, MAX_RECENT_PROJECTS);
}

/** 从最近项目中移除指定路径。 */
export function removeRecentProjectFromList(existing: readonly RecentProject[], projectPath: string): RecentProject[] {
  const normalized = normalizeProjectPath(projectPath);
  if (!normalized) return [...existing];
  return existing.filter((p) => normalizeProjectPath(p.path) !== normalized);
}

/** 构建推送给 Webview 的项目视图状态。 */
export function buildProjectsState(params: {
  readonly currentPath?: string;
  readonly recent: readonly RecentProject[];
  readonly configs: Readonly<Record<string, WorktreeProjectConfig>>;
}): ProjectsState {
  const currentPath = params.currentPath ? normalizeProjectPath(params.currentPath) : undefined;
  const recent = params.recent.map((item) => {
    const itemPath = normalizeProjectPath(item.path) || item.path;
    return {
      ...item,
      path: itemPath,
      ...(currentPath && itemPath === currentPath ? { isCurrent: true } : {}),
    };
  });
  return {
    ...(currentPath ? { currentPath } : {}),
    recent,
    configs: params.configs,
  };
}

/** 更新单个项目的 Worktree 配置（所有字段均为空时删除该条目以保持配置整洁）。 */
export function updateProjectConfigsMap(
  current: Readonly<Record<string, WorktreeProjectConfig>>,
  projectPath: string,
  config: WorktreeProjectConfig,
): Record<string, WorktreeProjectConfig> {
  const normalizedPath = normalizeProjectPath(projectPath);
  if (!normalizedPath) return { ...current };
  const next: Record<string, WorktreeProjectConfig> = {};
  for (const [k, v] of Object.entries(current)) {
    const normKey = normalizeProjectPath(k);
    if (normKey && normKey !== normalizedPath) {
      next[normKey] = v;
    }
  }
  const copyFiles = cleanStringList(config.copyFiles);
  const setupCommands = cleanStringList(config.setupCommands);
  const verifyCommands = cleanStringList(config.verifyCommands);
  const archiveCommands = cleanStringList(config.archiveCommands);
  const setupAgentStartupPolicy = parseStartupPolicy(config.setupAgentStartupPolicy);
  const portOffsetStep = parsePortOffsetStep(config.portOffsetStep);
  const defaultTabs = normalizeDefaultTabs(config.defaultTabs);

  const isEmpty =
    copyFiles.length === 0 &&
    setupCommands.length === 0 &&
    verifyCommands.length === 0 &&
    archiveCommands.length === 0 &&
    !setupAgentStartupPolicy &&
    !defaultTabs &&
    portOffsetStep === undefined;

  if (isEmpty) {
    delete next[normalizedPath];
  } else {
    next[normalizedPath] = {
      copyFiles,
      setupCommands,
      verifyCommands,
      ...(archiveCommands.length > 0 ? { archiveCommands } : {}),
      ...(setupAgentStartupPolicy ? { setupAgentStartupPolicy } : {}),
      ...(defaultTabs && defaultTabs.length > 0 ? { defaultTabs } : {}),
      ...(portOffsetStep !== undefined ? { portOffsetStep } : {}),
    };
  }
  return next;
}

/** 读取已持久化的 Worktree 端口偏移映射（路径 -> 正整数偏移）。 */
export function listWorktreePortOffsets(store: KeyValueStore): Record<string, number> {
  const raw = store.get<unknown>(WORKTREE_PORT_OFFSETS_KEY);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const norm = normalizeProjectPath(key);
    if (!norm) continue;
    if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value > 0) {
      result[norm] = value;
    }
  }
  return result;
}

/** 查询指定 Worktree 已分配的端口偏移值。 */
export function getWorktreePortOffset(store: KeyValueStore, worktreePath: string): number | undefined {
  const norm = normalizeProjectPath(worktreePath);
  if (!norm) return undefined;
  return listWorktreePortOffsets(store)[norm];
}

/**
 * 为指定 Worktree 确定性地分配端口偏移槽位（默认步长 100，即 100、200、300…；移除后自动复用空闲槽位）。
 * 若该路径已分配则直接返回既有偏移值。
 */
export async function allocateWorktreePortOffset(
  store: KeyValueStore,
  worktreePath: string,
  step = DEFAULT_PORT_OFFSET_STEP,
): Promise<number> {
  const norm = normalizeProjectPath(worktreePath);
  if (!norm) throw new Error('Invalid worktree path for port offset allocation');
  const effectiveStep = Number.isFinite(step) && Number.isInteger(step) && step >= 1 ? step : DEFAULT_PORT_OFFSET_STEP;
  const current = listWorktreePortOffsets(store);
  const existing = current[norm];
  if (existing !== undefined) return existing;

  const used = new Set(Object.values(current));
  let slot = 1;
  while (used.has(slot * effectiveStep)) {
    slot++;
  }
  const offset = slot * effectiveStep;
  current[norm] = offset;
  await store.update(WORKTREE_PORT_OFFSETS_KEY, current);
  return offset;
}

/** 释放指定 Worktree 占用的端口偏移槽位。 */
export async function releaseWorktreePortOffset(store: KeyValueStore, worktreePath: string): Promise<boolean> {
  const norm = normalizeProjectPath(worktreePath);
  if (!norm) return false;
  const current = listWorktreePortOffsets(store);
  if (!(norm in current)) return false;
  delete current[norm];
  await store.update(WORKTREE_PORT_OFFSETS_KEY, current);
  return true;
}

export interface WorktreeEnvParams {
  readonly mainRepoPath: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly portOffset?: number;
  readonly httpProxy?: string;
}

/** 构建 Worktree 生命周期钩子与终端共用的环境变量（含 Orca 兼容别名与代理设置）。 */
export function buildWorktreeEnv(params: WorktreeEnvParams): Record<string, string | undefined> {
  const extra: Record<string, string | undefined> = {
    HALO_ROOT_PATH: params.mainRepoPath,
    HALO_WORKTREE_PATH: params.worktreePath,
    HALO_WORKTREE_BRANCH: params.branch,
    ORCA_ROOT_PATH: params.mainRepoPath,
    ORCA_WORKTREE_PATH: params.worktreePath,
  };
  if (params.portOffset !== undefined && Number.isFinite(params.portOffset)) {
    extra.HALO_PORT_OFFSET = String(params.portOffset);
  }
  return processEnvWithProxy(extra, params.httpProxy);
}

export interface GitWorktreeEntry {
  readonly path: string;
  readonly head?: string;
  readonly branch?: string;
  readonly bare: boolean;
  readonly detached?: boolean;
  readonly main: boolean;
}

/** 解析 `git worktree list --porcelain` 输出。 */
export function parseGitWorktreeListPorcelain(stdout: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = [];
  let current: {
    path?: string;
    head?: string;
    branch?: string;
    bare: boolean;
    detached: boolean;
  } | undefined;

  const flush = () => {
    if (!current?.path) return;
    entries.push({
      path: current.path,
      ...(current.head ? { head: current.head } : {}),
      ...(current.branch ? { branch: current.branch } : {}),
      bare: current.bare,
      ...(current.detached ? { detached: true } : {}),
      main: entries.length === 0,
    });
    current = undefined;
  };

  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith('worktree ')) {
      flush();
      current = {
        path: resolve(line.slice(9).trim()),
        bare: false,
        detached: false,
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('HEAD ')) {
      current.head = line.slice(5).trim();
    } else if (line.startsWith('branch ')) {
      const ref = line.slice(7).trim();
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    } else if (line === 'bare') {
      current.bare = true;
    } else if (line === 'detached') {
      current.detached = true;
    }
  }
  flush();
  return entries;
}

/** 列出仓库关联的所有 git worktree。 */
export async function listGitWorktrees(repoPath: string): Promise<GitWorktreeEntry[]> {
  const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: resolve(repoPath) });
  return parseGitWorktreeListPorcelain(stdout);
}

/** 安全移除 Worktree 时检测到未提交改动或未合并提交。 */
export class WorktreeDirtyError extends Error {
  readonly code = 'WORKTREE_DIRTY' as const;
  readonly worktreePath: string;
  readonly dirtyFilesCount: number;
  readonly unmergedCommitsCount: number;
  readonly reason: 'dirty' | 'unmerged' | 'both';

  constructor(params: {
    readonly worktreePath: string;
    readonly dirtyFilesCount: number;
    readonly unmergedCommitsCount: number;
    readonly message?: string;
  }) {
    const reason =
      params.dirtyFilesCount > 0 && params.unmergedCommitsCount > 0
        ? 'both'
        : params.dirtyFilesCount > 0
          ? 'dirty'
          : 'unmerged';
    const defaultMessage =
      reason === 'both'
        ? `Worktree has ${params.dirtyFilesCount} uncommitted change(s) and ${params.unmergedCommitsCount} unmerged commit(s): ${params.worktreePath}`
        : reason === 'dirty'
          ? `Worktree has ${params.dirtyFilesCount} uncommitted change(s): ${params.worktreePath}`
          : `Worktree has ${params.unmergedCommitsCount} unmerged commit(s): ${params.worktreePath}`;
    super(params.message ?? defaultMessage);
    this.name = 'WorktreeDirtyError';
    this.worktreePath = params.worktreePath;
    this.dirtyFilesCount = params.dirtyFilesCount;
    this.unmergedCommitsCount = params.unmergedCommitsCount;
    this.reason = reason;
  }
}

export interface CreateWorktreeResult {
  readonly worktreePath: string;
  readonly branch: string;
  readonly copiedFiles: readonly string[];
  readonly skippedFiles: readonly string[];
  /** 当以 `parallel` / `runSetupInBackground` 模式创建时返回后台 setup 任务 Promise。 */
  readonly setupPromise?: Promise<void>;
}

const SETUP_COMMAND_TIMEOUT_MS = 300_000;
const ARCHIVE_COMMAND_TIMEOUT_MS = 120_000;

/**
 * 在主仓库旁创建 git worktree，复制配置的文件并执行准备命令（支持并行后台运行与环境变量注入）。
 */
export async function createProjectWorktree(params: {
  readonly repoPath: string;
  readonly branch?: string;
  readonly config: WorktreeProjectConfig;
  readonly log?: (line: string) => void;
  readonly httpProxy?: string;
  readonly portOffset?: number;
  readonly startupPolicy?: WorktreeStartupPolicy;
  readonly runSetupInBackground?: boolean;
}): Promise<CreateWorktreeResult> {
  const repoPath = resolve(params.repoPath);
  const realRepo = await realpath(repoPath).catch(() => repoPath);
  const branch = params.branch?.trim() || `wt-${new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 19)}`;
  if (branch.startsWith('-')) {
    throw new Error(`Invalid branch name: ${branch}`);
  }
  await execFileAsync('git', ['check-ref-format', '--branch', branch], { cwd: repoPath });

  const safeSuffix = branch.replace(/[^a-zA-Z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'worktree';
  const worktreePath = join(dirname(repoPath), `${basename(repoPath)}-${safeSuffix}`);

  const branchExists = await execFileAsync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repoPath })
    .then(() => true)
    .catch(() => false);
  const wtArgs = branchExists
    ? ['worktree', 'add', '--', worktreePath, branch]
    : ['worktree', 'add', '-b', branch, '--', worktreePath];
  await execFileAsync('git', wtArgs, { cwd: repoPath });
  params.log?.(`已创建 git worktree：${worktreePath} (${branch})`);

  const realWorktree = await realpath(worktreePath).catch(() => worktreePath);
  const copiedFiles: string[] = [];
  const skippedFiles: string[] = [];

  for (const rel of params.config.copyFiles) {
    const src = resolve(repoPath, rel);
    const dst = resolve(worktreePath, rel);
    if (!isInsideDir(repoPath, src) || !isInsideDir(worktreePath, dst)) {
      skippedFiles.push(rel);
      continue;
    }
    try {
      const realSrc = await realpath(src);
      if (realSrc === realRepo || !isInsideDir(realRepo, realSrc)) {
        skippedFiles.push(rel);
        continue;
      }
      const srcInfo = await stat(realSrc);
      await mkdir(dirname(dst), { recursive: true });
      const realDstParent = await realpath(dirname(dst));
      if (realDstParent !== realWorktree && !isInsideDir(realWorktree, realDstParent)) {
        skippedFiles.push(rel);
        continue;
      }
      if (srcInfo.isDirectory()) {
        const copyDirSafe = async (curSrc: string, curDst: string, visited: Set<string>): Promise<void> => {
          await mkdir(curDst, { recursive: true });
          const entries = await readdir(curSrc, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.name === '.git') continue;
            const entrySrc = join(curSrc, entry.name);
            const entryDst = join(curDst, entry.name);
            const entryLstat = await lstat(entrySrc);
            if (entryLstat.isSymbolicLink()) {
              const resolvedTarget = await realpath(entrySrc).catch(() => undefined);
              if (!resolvedTarget || !isInsideDir(realRepo, resolvedTarget)) continue;
              const targetStat = await stat(resolvedTarget).catch(() => undefined);
              if (!targetStat) continue;
              if (targetStat.isDirectory()) {
                if (visited.has(resolvedTarget)) continue;
                const nextVisited = new Set(visited);
                nextVisited.add(resolvedTarget);
                await copyDirSafe(resolvedTarget, entryDst, nextVisited);
              } else if (targetStat.isFile()) {
                await cp(resolvedTarget, entryDst);
              }
              continue;
            }
            if (entryLstat.isDirectory()) {
              const resolvedDir = await realpath(entrySrc).catch(() => undefined);
              if (!resolvedDir || !isInsideDir(realRepo, resolvedDir)) continue;
              if (visited.has(resolvedDir)) continue;
              const nextVisited = new Set(visited);
              nextVisited.add(resolvedDir);
              await copyDirSafe(resolvedDir, entryDst, nextVisited);
            } else if (entryLstat.isFile()) {
              await cp(entrySrc, entryDst);
            }
          }
        };
        await copyDirSafe(realSrc, dst, new Set([realSrc]));
      } else {
        await cp(realSrc, dst);
      }
      copiedFiles.push(rel);
    } catch {
      skippedFiles.push(rel);
    }
  }

  const setupEnv = buildWorktreeEnv({
    mainRepoPath: repoPath,
    worktreePath,
    branch,
    ...(params.portOffset !== undefined ? { portOffset: params.portOffset } : {}),
    ...(params.httpProxy !== undefined ? { httpProxy: params.httpProxy } : {}),
  });

  const runSetup = async (): Promise<void> => {
    for (const cmd of params.config.setupCommands) {
      params.log?.(`执行准备命令 (${worktreePath})：${cmd}`);
      await runShellCommand(cmd, worktreePath, {
        log: params.log,
        env: setupEnv,
        timeoutMs: SETUP_COMMAND_TIMEOUT_MS,
        label: 'setup',
      });
    }
  };

  const effectivePolicy = params.startupPolicy ?? params.config.setupAgentStartupPolicy ?? 'wait-for-setup';
  const background = params.runSetupInBackground ?? effectivePolicy === 'parallel';

  if (background) {
    const setupPromise = runSetup();
    return { worktreePath, branch, copiedFiles, skippedFiles, setupPromise };
  }

  await runSetup();
  return { worktreePath, branch, copiedFiles, skippedFiles };
}

/**
 * 安全移除一个非主仓库的 git worktree：
 * - 非 `force` 模式下检查未提交改动与未合并提交，存在时抛出 `WorktreeDirtyError`
 * - 移除前在 worktree 目录内执行 `archiveCommands`（注入 `buildWorktreeEnv`，超时 120s）
 * - 返回主仓库路径，便于调用方把工作区切回主仓库
 */
export async function removeProjectWorktree(params: {
  readonly worktreePath: string;
  readonly log?: (line: string) => void;
  readonly archiveCommands?: readonly string[];
  readonly force?: boolean;
  readonly httpProxy?: string;
  readonly portOffset?: number;
  /** 脏工作区校验通过后、执行归档与删除前回调（用于安全停止绑定在该 worktree 的后端，避免取消强删时误杀）。 */
  readonly onBeforeRemove?: () => Promise<void> | void;
}): Promise<{ readonly mainRepoPath: string }> {
  const canonicalPath = async (p: string): Promise<string> => {
    const resolved = await realpath(p).catch(() => resolve(p));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const target = resolve(params.worktreePath);
  const worktrees = await listGitWorktrees(target);
  const mainEntry = worktrees[0];
  if (!mainEntry) throw new Error('not a git worktree');
  const mainRepoPath = mainEntry.path;
  const [canonicalTarget, canonicalMain, ...canonicalEntries] = await Promise.all([
    canonicalPath(target),
    canonicalPath(mainRepoPath),
    ...worktrees.map((entry) => canonicalPath(entry.path)),
  ]);
  if (canonicalMain === canonicalTarget) {
    throw new Error('cannot remove the main repository worktree');
  }
  const targetIdx = canonicalEntries.findIndex((p) => p === canonicalTarget);
  const targetEntry = targetIdx >= 0 ? worktrees[targetIdx] : undefined;

  if (!params.force) {
    let dirtyFilesCount = 0;
    try {
      const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], { cwd: target });
      dirtyFilesCount = statusOut.split(/\r?\n/u).filter((line) => line.trim().length > 0).length;
    } catch {
      dirtyFilesCount = 0;
    }

    let unmergedCommitsCount = 0;
    if (mainEntry.head && targetEntry?.head && mainEntry.head !== targetEntry.head) {
      try {
        const { stdout: countOut } = await execFileAsync(
          'git',
          ['rev-list', '--count', `${mainEntry.head}..${targetEntry.head}`],
          { cwd: mainRepoPath },
        );
        const parsed = Number.parseInt(countOut.trim(), 10);
        if (Number.isFinite(parsed) && parsed > 0) unmergedCommitsCount = parsed;
      } catch {
        unmergedCommitsCount = 0;
      }
    }

    if (dirtyFilesCount > 0 || unmergedCommitsCount > 0) {
      throw new WorktreeDirtyError({
        worktreePath: target,
        dirtyFilesCount,
        unmergedCommitsCount,
      });
    }
  }

  await params.onBeforeRemove?.();

  const archiveCommands = params.archiveCommands ?? [];
  if (archiveCommands.length > 0) {
    const archiveEnv = buildWorktreeEnv({
      mainRepoPath,
      worktreePath: target,
      branch: targetEntry?.branch ?? '',
      ...(params.portOffset !== undefined ? { portOffset: params.portOffset } : {}),
      ...(params.httpProxy !== undefined ? { httpProxy: params.httpProxy } : {}),
    });
    for (const cmd of archiveCommands) {
      params.log?.(`执行归档命令 (${target})：${cmd}`);
      await runShellCommand(cmd, target, {
        log: params.log,
        env: archiveEnv,
        timeoutMs: ARCHIVE_COMMAND_TIMEOUT_MS,
        label: 'archive',
      });
    }
  }

  const removeArgs = params.force
    ? ['worktree', 'remove', '--force', '--', target]
    : ['worktree', 'remove', '--', target];
  await execFileAsync('git', removeArgs, { cwd: mainRepoPath });
  params.log?.(`已移除 git worktree：${target}`);
  return { mainRepoPath };
}

function isInsideDir(root: string, target: string): boolean {
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const normTarget = process.platform === 'win32' ? target.toLowerCase() : target;
  const rel = relative(normRoot, normTarget);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

interface RunShellCommandOptions {
  readonly log?: (line: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly label?: string;
}

function runShellCommand(command: string, cwd: string, options: RunShellCommandOptions = {}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? SETUP_COMMAND_TIMEOUT_MS;
  const label = options.label ?? 'setup';
  const log = options.log;

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const child = spawn(command, {
      cwd,
      shell: true,
      ...(options.env ? { env: options.env } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    trackChild(child);

    const errTail: string[] = [];
    const stdout = new LineSplitter((line) => {
      if (line.trim()) log?.(`[${label}] ${line}`);
    });
    const stderr = new LineSplitter((line) => {
      const trimmed = line.trimEnd();
      if (!trimmed) return;
      errTail.push(trimmed);
      if (errTail.length > 25) errTail.shift();
      log?.(`[${label}:err] ${trimmed}`);
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void stopRuntime(child, 2_000);
      rejectPromise(new Error(`${label === 'archive' ? 'Archive' : 'Setup'} command timed out: ${command}`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.once('exit', (code) => {
      stdout.flush();
      stderr.flush();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`Command failed (${code}): ${command}${errTail.length ? `\n${errTail.join('\n')}` : ''}`));
    });
  });
}
