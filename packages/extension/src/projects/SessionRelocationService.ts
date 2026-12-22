/**
 * 项目会话安全搬迁服务（Safe Project Session Relocation）：
 * 当用户重命名或移动本地项目目录时，提供：
 * 1. 只读预演（dry-run preview）：识别 Claude Code、CodeBuddy 与 Halo 项目/注册表受影响范围及冲突；
 * 2. 迁移前完整备份：将所有待改动目录与已存在目标目录完整备份至 `<storageRoot>/relocation-backups/<id>/`；
 * 3. 安全迁移与路径改写：搬迁目录并精确改写 `.jsonl` / `sessions-index.json` 中的 `cwd` / `projectPath`；
 * 4. 一键回滚：基于 `manifest.json` 将源目录与目标目录精确恢复至迁移前状态。
 */
import { randomUUID } from 'node:crypto';
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve, sep as pathSep } from 'node:path';
import type {
  RecentProject,
  SessionRelocationPlan,
  SessionRelocationRecord,
  SessionRelocationTargetItem,
  WorktreeProjectConfig,
} from '@harness-deck/shared';
import { encodeClaudeProjectDir, resolveClaudeConfigDir } from '../claude/sessions.ts';
import { encodeCodebuddyProjectDir, resolveCodebuddyConfigDir } from '../codebuddy/sessions.ts';
import { isPathInsideProject, normalizeProjectPath } from './ProjectService.ts';

export const SESSION_RELOCATION_HISTORY_KEY = 'harnessDeck.sessionRelocations';

const RELOCATION_BACKUPS_DIR = 'relocation-backups';
const MANIFEST_FILENAME = 'manifest.json';
const MAX_RELOCATION_HISTORY = 50;
const WINDOWS_DRIVE_RE = /^([a-zA-Z]):(?:([\\/])(.*))?$/u;

type DiskRelocationStore = 'claude' | 'codebuddy';

export interface RelocationContext {
  readonly storageRoot: string;
  readonly claudeConfigDir?: string;
  readonly codebuddyConfigDir?: string;
  readonly haloRecentProjects?: readonly RecentProject[];
  readonly haloProjectConfigs?: Readonly<Record<string, WorktreeProjectConfig>>;
  readonly haloRegistryProjectPaths?: readonly string[];
}

export interface RelocationManifestStoreEntry {
  readonly store: DiskRelocationStore;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly sameDirectory: boolean;
  readonly existedTarget: boolean;
  readonly sourceBackupSubdir: string;
  readonly targetBackupSubdir?: string;
}

export interface RelocationManifest {
  readonly version: 1;
  readonly id: string;
  readonly oldPath: string;
  readonly newPath: string;
  readonly migratedAt: number;
  readonly totalSessions: number;
  readonly stores: readonly RelocationManifestStoreEntry[];
  readonly rolledBack?: boolean;
  readonly rolledBackAt?: number;
}

function isWindowsStylePath(pathValue: string): boolean {
  return WINDOWS_DRIVE_RE.test(pathValue) || pathValue.startsWith('\\\\');
}

function pathsEqual(a: string, b: string): boolean {
  const normA = normalizeProjectPath(a);
  const normB = normalizeProjectPath(b);
  if (!normA || !normB) return false;
  const caseInsensitive =
    process.platform === 'win32' || isWindowsStylePath(normA) || isWindowsStylePath(normB);
  return caseInsensitive ? normA.toLowerCase() === normB.toLowerCase() : normA === normB;
}

function isDiskStore(store: SessionRelocationTargetItem['store']): store is DiskRelocationStore {
  return store === 'claude' || store === 'codebuddy';
}

function storeDisplayName(store: DiskRelocationStore): string {
  return store === 'claude' ? 'Claude Code' : 'CodeBuddy';
}

function resolveOptionalConfigDir(
  override: string | undefined,
  fallback: () => string,
): string | undefined {
  if (override === undefined) return fallback();
  const trimmed = override.trim();
  return trimmed ? resolve(trimmed) : undefined;
}

async function pathExists(targetPath: string): Promise<boolean> {
  return lstat(targetPath)
    .then(() => true)
    .catch(() => false);
}

async function isDirectory(targetPath: string): Promise<boolean> {
  return stat(targetPath)
    .then((s) => s.isDirectory())
    .catch(() => false);
}

function assertPathWithin(baseDir: string, candidatePath: string, label: string): void {
  const resolvedBase = resolve(baseDir);
  const resolvedCandidate = resolve(candidatePath);
  const baseWithSep = resolvedBase.endsWith(pathSep) ? resolvedBase : `${resolvedBase}${pathSep}`;
  if (resolvedCandidate !== resolvedBase && !resolvedCandidate.startsWith(baseWithSep)) {
    throw new Error(`${label} escapes backup directory: ${candidatePath}`);
  }
}

async function countNestedJsonlFiles(dirPath: string): Promise<number> {
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
  let count = 0;
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      count += 1;
    } else if (entry.isDirectory()) {
      count += await countNestedJsonlFiles(join(dirPath, entry.name));
    }
  }
  return count;
}

async function countDiskStoreSessions(dirPath: string): Promise<{
  readonly primary: number;
  readonly subagents: number;
}> {
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
  let primary = 0;
  let subagents = 0;
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      if (entry.name.startsWith('agent-')) {
        subagents += 1;
      } else {
        primary += 1;
      }
    } else if (entry.isDirectory()) {
      subagents += await countNestedJsonlFiles(join(dirPath, entry.name));
    }
  }
  return { primary, subagents };
}

/**
 * 将路径中匹配 `oldPrefix` 的前缀精确替换为 `newPrefix`，保留嵌套子路径并避免误伤兄弟前缀目录。
 * 若路径不位于 `oldPrefix` 下，返回 `undefined`。
 */
export function rewritePathPrefix(
  rawValue: string,
  rawOldPrefix: string,
  rawNewPrefix: string,
): string | undefined {
  const oldNorm = normalizeProjectPath(rawOldPrefix);
  const newNorm = normalizeProjectPath(rawNewPrefix);
  const valNorm = normalizeProjectPath(rawValue);
  if (!oldNorm || !newNorm || !valNorm) return undefined;

  const caseInsensitive =
    process.platform === 'win32' || isWindowsStylePath(oldNorm) || isWindowsStylePath(valNorm);
  const cmpOld = caseInsensitive ? oldNorm.toLowerCase() : oldNorm;
  const cmpVal = caseInsensitive ? valNorm.toLowerCase() : valNorm;

  if (cmpVal === cmpOld) {
    return newNorm;
  }

  const sep = isWindowsStylePath(newNorm) ? '\\' : '/';
  if (cmpOld === '/' || cmpOld.endsWith('\\') || cmpOld.endsWith('/')) {
    if (!cmpVal.startsWith(cmpOld)) return undefined;
    const remainder = valNorm.slice(oldNorm.length).replace(/^[\\/]+/u, '');
    const converted = remainder.replace(/[\\/]+/gu, sep);
    const base = newNorm.endsWith(sep) ? newNorm : `${newNorm}${sep}`;
    return converted ? `${base}${converted}` : newNorm;
  }

  if (cmpVal.startsWith(`${cmpOld}/`) || cmpVal.startsWith(`${cmpOld}\\`)) {
    const remainder = valNorm.slice(oldNorm.length + 1);
    const converted = remainder.replace(/[\\/]+/gu, sep);
    const base = newNorm.endsWith(sep) ? newNorm.slice(0, -1) : newNorm;
    return converted ? `${base}${sep}${converted}` : newNorm;
  }

  return undefined;
}

function rewriteJsonlContent(
  content: string,
  oldPath: string,
  newPath: string,
): { readonly content: string; readonly changed: boolean } {
  const lines = content.split('\n');
  let changed = false;

  const rewrittenLines = lines.map((rawLine) => {
    const hasCr = rawLine.endsWith('\r');
    const line = hasCr ? rawLine.slice(0, -1) : rawLine;
    const trimmed = line.trim();
    if (!trimmed) return rawLine;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return rawLine;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return rawLine;
    }

    const record = parsed as Record<string, unknown>;
    let lineChanged = false;
    for (const key of ['cwd', 'projectPath'] as const) {
      const current = record[key];
      if (typeof current === 'string') {
        const next = rewritePathPrefix(current, oldPath, newPath);
        if (next !== undefined && next !== current) {
          record[key] = next;
          lineChanged = true;
        }
      }
    }

    if (!lineChanged) return rawLine;
    changed = true;
    const serialized = JSON.stringify(record);
    return hasCr ? `${serialized}\r` : serialized;
  });

  return { content: changed ? rewrittenLines.join('\n') : content, changed };
}

function rewriteSessionsIndexValue(
  value: unknown,
  oldPath: string,
  newPath: string,
  sourceStoreDir: string,
  targetStoreDir: string,
): boolean {
  if (Array.isArray(value)) {
    let changed = false;
    for (const item of value) {
      if (rewriteSessionsIndexValue(item, oldPath, newPath, sourceStoreDir, targetStoreDir)) {
        changed = true;
      }
    }
    return changed;
  }

  if (!value || typeof value !== 'object') {
    return false;
  }

  const obj = value as Record<string, unknown>;
  let changed = false;
  for (const [key, entryVal] of Object.entries(obj)) {
    if (typeof entryVal === 'string') {
      if (key === 'cwd' || key === 'projectPath' || key === 'originalPath') {
        const next = rewritePathPrefix(entryVal, oldPath, newPath);
        if (next !== undefined && next !== entryVal) {
          obj[key] = next;
          changed = true;
        }
      } else if (key === 'fullPath') {
        const next =
          (!pathsEqual(sourceStoreDir, targetStoreDir)
            ? rewritePathPrefix(entryVal, sourceStoreDir, targetStoreDir)
            : undefined) ?? rewritePathPrefix(entryVal, oldPath, newPath);
        if (next !== undefined && next !== entryVal) {
          obj[key] = next;
          changed = true;
        }
      }
    } else if (entryVal && typeof entryVal === 'object') {
      if (rewriteSessionsIndexValue(entryVal, oldPath, newPath, sourceStoreDir, targetStoreDir)) {
        changed = true;
      }
    }
  }
  return changed;
}

async function rewriteSessionsIndexFile(
  filePath: string,
  oldPath: string,
  newPath: string,
  sourceStoreDir: string,
  targetStoreDir: string,
): Promise<void> {
  const st = await stat(filePath).catch(() => undefined);
  const raw = await readFile(filePath, 'utf8');
  if (!raw.trim()) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 损坏的索引文件保持原样，避免破坏原始数据
    return;
  }

  const changed = rewriteSessionsIndexValue(
    parsed,
    oldPath,
    newPath,
    sourceStoreDir,
    targetStoreDir,
  );
  if (!changed) return;

  const trailingNewline = raw.endsWith('\n') ? '\n' : '';
  await writeFile(filePath, `${JSON.stringify(parsed, null, 2)}${trailingNewline}`, 'utf8');
  if (st) {
    await utimes(filePath, st.atime, st.mtime).catch(() => undefined);
  }
}

async function rewriteStoreDirectoryFiles(
  rootDir: string,
  oldPath: string,
  newPath: string,
  sourceStoreDir: string,
  targetStoreDir: string,
): Promise<void> {
  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const absPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      await rewriteStoreDirectoryFiles(absPath, oldPath, newPath, sourceStoreDir, targetStoreDir);
      continue;
    }
    if (!entry.isFile()) continue;

    if (entry.name.endsWith('.jsonl')) {
      const st = await stat(absPath).catch(() => undefined);
      const raw = await readFile(absPath, 'utf8');
      const { content, changed } = rewriteJsonlContent(raw, oldPath, newPath);
      if (changed) {
        await writeFile(absPath, content, 'utf8');
        if (st) {
          await utimes(absPath, st.atime, st.mtime).catch(() => undefined);
        }
      }
    } else if (entry.name === 'sessions-index.json') {
      await rewriteSessionsIndexFile(absPath, oldPath, newPath, sourceStoreDir, targetStoreDir);
    }
  }
}

async function movePath(fromPath: string, toPath: string): Promise<void> {
  try {
    await rename(fromPath, toPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EXDEV') throw err;
    await cp(fromPath, toPath, { recursive: true, preserveTimestamps: true });
    await rm(fromPath, { recursive: true, force: true });
  }
}

async function restoreStoreEntryFromBackup(
  backupDir: string,
  entry: RelocationManifestStoreEntry,
  stageToken: string,
): Promise<void> {
  const sourceBackupAbs = join(backupDir, entry.sourceBackupSubdir);
  assertPathWithin(backupDir, sourceBackupAbs, 'Source backup path');

  if (entry.sameDirectory) {
    const parentDir = dirname(entry.sourcePath);
    await mkdir(parentDir, { recursive: true });
    const stagePath = join(parentDir, `.halo-reloc-restore-${stageToken}-${entry.store}`);
    await rm(stagePath, { recursive: true, force: true });
    try {
      await cp(sourceBackupAbs, stagePath, { recursive: true, preserveTimestamps: true });
      await rm(entry.sourcePath, { recursive: true, force: true });
      await movePath(stagePath, entry.sourcePath);
    } catch (err) {
      await rm(stagePath, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    return;
  }

  // 1. 先恢复源目录
  const sourceParent = dirname(entry.sourcePath);
  await mkdir(sourceParent, { recursive: true });
  const sourceStage = join(sourceParent, `.halo-reloc-restore-src-${stageToken}-${entry.store}`);
  await rm(sourceStage, { recursive: true, force: true });
  try {
    await cp(sourceBackupAbs, sourceStage, { recursive: true, preserveTimestamps: true });
    await rm(entry.sourcePath, { recursive: true, force: true });
    await movePath(sourceStage, entry.sourcePath);
  } catch (err) {
    await rm(sourceStage, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }

  // 2. 再清理或恢复目标目录至迁移前状态
  if (entry.existedTarget && entry.targetBackupSubdir) {
    const targetBackupAbs = join(backupDir, entry.targetBackupSubdir);
    assertPathWithin(backupDir, targetBackupAbs, 'Target backup path');
    const targetParent = dirname(entry.targetPath);
    await mkdir(targetParent, { recursive: true });
    const targetStage = join(targetParent, `.halo-reloc-restore-dst-${stageToken}-${entry.store}`);
    await rm(targetStage, { recursive: true, force: true });
    try {
      await cp(targetBackupAbs, targetStage, { recursive: true, preserveTimestamps: true });
      await rm(entry.targetPath, { recursive: true, force: true });
      await movePath(targetStage, entry.targetPath);
    } catch (err) {
      await rm(targetStage, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  } else {
    await rm(entry.targetPath, { recursive: true, force: true });
  }
}

function validateAndNormalizePaths(oldPath: string, newPath: string): {
  readonly oldPath: string;
  readonly newPath: string;
} {
  const normOld = normalizeProjectPath(oldPath);
  const normNew = normalizeProjectPath(newPath);
  if (!normOld || !normNew) {
    throw new Error('Both source and target project paths must be non-empty.');
  }
  if (pathsEqual(normOld, normNew)) {
    throw new Error(`Source and target project paths are identical: ${normOld}`);
  }
  return { oldPath: normOld, newPath: normNew };
}

/** 解析 globalState 中保存的会话搬迁历史记录。 */
export function parseSessionRelocationHistory(raw: unknown): SessionRelocationRecord[] {
  if (!Array.isArray(raw)) return [];
  const byId = new Map<string, SessionRelocationRecord>();

  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Partial<SessionRelocationRecord>;
    if (typeof rec.id !== 'string' || !rec.id.trim()) continue;
    if (typeof rec.oldPath !== 'string' || !rec.oldPath.trim()) continue;
    if (typeof rec.newPath !== 'string' || !rec.newPath.trim()) continue;
    if (typeof rec.backupDir !== 'string' || !rec.backupDir.trim()) continue;
    if (typeof rec.migratedAt !== 'number' || !Number.isFinite(rec.migratedAt)) continue;
    if (
      typeof rec.totalSessions !== 'number' ||
      !Number.isFinite(rec.totalSessions) ||
      rec.totalSessions < 0
    ) {
      continue;
    }

    const oldPath = normalizeProjectPath(rec.oldPath);
    const newPath = normalizeProjectPath(rec.newPath);
    if (!oldPath || !newPath) continue;

    const parsed: SessionRelocationRecord = {
      id: rec.id.trim(),
      oldPath,
      newPath,
      migratedAt: rec.migratedAt,
      totalSessions: Math.floor(rec.totalSessions),
      backupDir: rec.backupDir.trim(),
      ...(rec.rolledBack === true ? { rolledBack: true } : {}),
    };
    byId.set(parsed.id, parsed);
  }

  return [...byId.values()]
    .sort((a, b) => b.migratedAt - a.migratedAt)
    .slice(0, MAX_RELOCATION_HISTORY);
}

/**
 * 严格只读预演项目会话搬迁范围（不修改磁盘上的任何文件）。
 */
export async function previewSessionRelocation(
  oldPath: string,
  newPath: string,
  ctx: RelocationContext,
): Promise<SessionRelocationPlan> {
  const { oldPath: normOld, newPath: normNew } = validateAndNormalizePaths(oldPath, newPath);

  const items: SessionRelocationTargetItem[] = [];
  const warnings: string[] = [];

  // 1. Claude Code 会话目录
  const claudeConfigDir = resolveOptionalConfigDir(ctx.claudeConfigDir, resolveClaudeConfigDir);
  if (claudeConfigDir) {
    const sourcePath = join(claudeConfigDir, 'projects', encodeClaudeProjectDir(normOld));
    const targetPath = join(claudeConfigDir, 'projects', encodeClaudeProjectDir(normNew));
    if (await isDirectory(sourcePath)) {
      const counts = await countDiskStoreSessions(sourcePath);
      const sameDir = pathsEqual(sourcePath, targetPath);
      const hasConflict = !sameDir && (await pathExists(targetPath));
      items.push({
        store: 'claude',
        sourcePath,
        targetPath,
        sessionCount: counts.primary,
        hasConflict,
      });
      if (hasConflict) {
        warnings.push(
          `Target directory already exists for Claude Code: ${targetPath} (enable overwrite to replace).`,
        );
      } else if (sameDir) {
        warnings.push(
          `Encoded directory for Claude Code is unchanged (${sourcePath}); session files will be updated in place.`,
        );
      }
    }
  }

  // 2. CodeBuddy 会话目录
  const codebuddyConfigDir = resolveOptionalConfigDir(
    ctx.codebuddyConfigDir,
    resolveCodebuddyConfigDir,
  );
  if (codebuddyConfigDir) {
    const sourcePath = join(codebuddyConfigDir, 'projects', encodeCodebuddyProjectDir(normOld));
    const targetPath = join(codebuddyConfigDir, 'projects', encodeCodebuddyProjectDir(normNew));
    if (await isDirectory(sourcePath)) {
      const counts = await countDiskStoreSessions(sourcePath);
      const sameDir = pathsEqual(sourcePath, targetPath);
      const hasConflict = !sameDir && (await pathExists(targetPath));
      items.push({
        store: 'codebuddy',
        sourcePath,
        targetPath,
        sessionCount: counts.primary,
        hasConflict,
      });
      if (hasConflict) {
        warnings.push(
          `Target directory already exists for CodeBuddy: ${targetPath} (enable overwrite to replace).`,
        );
      } else if (sameDir) {
        warnings.push(
          `Encoded directory for CodeBuddy is unchanged (${sourcePath}); session files will be updated in place.`,
        );
      }
    }
  }

  // 3. Halo 项目配置与最近项目
  const matchedRecentCount = (ctx.haloRecentProjects ?? []).filter((p) =>
    isPathInsideProject(normOld, p.path),
  ).length;
  const matchedConfigCount = Object.keys(ctx.haloProjectConfigs ?? {}).filter((k) =>
    isPathInsideProject(normOld, k),
  ).length;
  if (matchedRecentCount > 0 || matchedConfigCount > 0) {
    items.push({
      store: 'halo-projects',
      sourcePath: normOld,
      targetPath: normNew,
      sessionCount: 0,
      hasConflict: false,
    });
  }

  // 4. Halo 跨项目会话注册表
  const matchedRegistryCount = (ctx.haloRegistryProjectPaths ?? []).filter((p) =>
    isPathInsideProject(normOld, p),
  ).length;
  if (matchedRegistryCount > 0) {
    items.push({
      store: 'halo-registry',
      sourcePath: normOld,
      targetPath: normNew,
      sessionCount: matchedRegistryCount,
      hasConflict: false,
    });
  }

  const totalSessions = items.reduce((sum, item) => sum + item.sessionCount, 0);

  // 目标项目目录尚未落盘提示
  const newPathStat = await stat(normNew).catch(() => undefined);
  if (!newPathStat) {
    warnings.push(`Target project path does not exist on disk yet: ${normNew}`);
  } else if (!newPathStat.isDirectory()) {
    warnings.push(`Target project path exists on disk but is not a directory: ${normNew}`);
  }

  if (totalSessions === 0) {
    warnings.push(`No sessions found for ${normOld}.`);
  }

  return {
    oldPath: normOld,
    newPath: normNew,
    items,
    totalSessions,
    warnings,
  };
}

/**
 * 执行项目会话路径搬迁：
 * 1. 先检查路径合法性与磁盘目录冲突（未传 `overwrite: true` 时拒绝覆盖）；
 * 2. 修改任何 CLI 目录前，先在 `<storageRoot>/relocation-backups/<id>/` 写入完整备份与 `manifest.json`；
 * 3. 复制并改写 `.jsonl` 与 `sessions-index.json` 中的 `cwd` / `projectPath` 后再切换并删除旧目录。
 */
export async function executeSessionRelocation(
  oldPath: string,
  newPath: string,
  ctx: RelocationContext & { overwrite?: boolean; now?: number },
): Promise<{
  record: SessionRelocationRecord;
  plan: SessionRelocationPlan;
  migratedHaloPaths: { oldPath: string; newPath: string };
}> {
  const plan = await previewSessionRelocation(oldPath, newPath, ctx);

  const diskItems = plan.items.filter((item): item is SessionRelocationTargetItem & {
    readonly store: DiskRelocationStore;
  } => isDiskStore(item.store));

  const conflicts = diskItems.filter((item) => item.hasConflict);
  if (conflicts.length > 0 && ctx.overwrite !== true) {
    const details = conflicts
      .map((item) => `${storeDisplayName(item.store)}: ${item.targetPath}`)
      .join(', ');
    throw new Error(
      `Refusing to relocate because target session directory already exists (${details}). Set overwrite: true to replace.`,
    );
  }

  const now = ctx.now ?? Date.now();
  const id = `reloc-${now}-${randomUUID().slice(0, 8)}`;
  const backupDir = join(resolve(ctx.storageRoot), RELOCATION_BACKUPS_DIR, id);
  await mkdir(backupDir, { recursive: true });

  // 阶段一：在触碰任何 CLI 目录之前完成所有受影响目录的完整备份并落盘 manifest.json
  const manifestStores: RelocationManifestStoreEntry[] = [];
  for (const item of diskItems) {
    const sameDirectory = pathsEqual(item.sourcePath, item.targetPath);
    const existedTarget = !sameDirectory && (await pathExists(item.targetPath));

    const sourceBackupSubdir = join('stores', item.store, 'source');
    const sourceBackupAbs = join(backupDir, sourceBackupSubdir);
    await mkdir(dirname(sourceBackupAbs), { recursive: true });
    await cp(item.sourcePath, sourceBackupAbs, { recursive: true, preserveTimestamps: true });

    let targetBackupSubdir: string | undefined;
    if (existedTarget) {
      targetBackupSubdir = join('stores', item.store, 'target');
      const targetBackupAbs = join(backupDir, targetBackupSubdir);
      await mkdir(dirname(targetBackupAbs), { recursive: true });
      await cp(item.targetPath, targetBackupAbs, { recursive: true, preserveTimestamps: true });
    }

    manifestStores.push({
      store: item.store,
      sourcePath: item.sourcePath,
      targetPath: item.targetPath,
      sameDirectory,
      existedTarget,
      sourceBackupSubdir,
      ...(targetBackupSubdir ? { targetBackupSubdir } : {}),
    });
  }

  const manifest: RelocationManifest = {
    version: 1,
    id,
    oldPath: plan.oldPath,
    newPath: plan.newPath,
    migratedAt: now,
    totalSessions: plan.totalSessions,
    stores: manifestStores,
  };
  await writeFile(join(backupDir, MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  // 阶段二：逐个暂存、改写路径、切换目标目录并清理源目录；若中途失败自动从备份回滚已改动存储
  const completedEntries: RelocationManifestStoreEntry[] = [];
  try {
    for (const entry of manifestStores) {
      if (entry.sameDirectory) {
        await rewriteStoreDirectoryFiles(
          entry.targetPath,
          plan.oldPath,
          plan.newPath,
          entry.sourcePath,
          entry.targetPath,
        );
        completedEntries.push(entry);
        continue;
      }

      const targetParent = dirname(entry.targetPath);
      await mkdir(targetParent, { recursive: true });
      const stagePath = join(targetParent, `.halo-reloc-stage-${id}-${entry.store}`);
      await rm(stagePath, { recursive: true, force: true });

      try {
        await cp(entry.sourcePath, stagePath, { recursive: true, preserveTimestamps: true });
        await rewriteStoreDirectoryFiles(
          stagePath,
          plan.oldPath,
          plan.newPath,
          entry.sourcePath,
          entry.targetPath,
        );

        if (entry.existedTarget) {
          await rm(entry.targetPath, { recursive: true, force: true });
        }
        await movePath(stagePath, entry.targetPath);
      } catch (err) {
        await rm(stagePath, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }

      // 仅在目标目录完全就绪后再删除旧目录
      await rm(entry.sourcePath, { recursive: true, force: true });
      completedEntries.push(entry);
    }
  } catch (err) {
    let revertedCleanly = true;
    for (const completed of [...completedEntries].reverse()) {
      try {
        await restoreStoreEntryFromBackup(backupDir, completed, `abort-${id}`);
      } catch {
        revertedCleanly = false;
      }
    }
    if (revertedCleanly) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw err;
  }

  const record: SessionRelocationRecord = {
    id,
    oldPath: plan.oldPath,
    newPath: plan.newPath,
    migratedAt: now,
    totalSessions: plan.totalSessions,
    backupDir,
  };

  return {
    record,
    plan,
    migratedHaloPaths: {
      oldPath: plan.oldPath,
      newPath: plan.newPath,
    },
  };
}

function parseManifest(raw: unknown, relocationId: string): RelocationManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Corrupted relocation manifest for "${relocationId}".`);
  }
  const obj = raw as Partial<RelocationManifest>;
  if (
    typeof obj.id !== 'string' ||
    typeof obj.oldPath !== 'string' ||
    typeof obj.newPath !== 'string' ||
    typeof obj.migratedAt !== 'number' ||
    !Array.isArray(obj.stores)
  ) {
    throw new Error(`Invalid relocation manifest schema for "${relocationId}".`);
  }

  for (const entry of obj.stores) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      !isDiskStore((entry as Partial<RelocationManifestStoreEntry>).store as SessionRelocationTargetItem['store']) ||
      typeof entry.sourcePath !== 'string' ||
      typeof entry.targetPath !== 'string' ||
      typeof entry.sourceBackupSubdir !== 'string'
    ) {
      throw new Error(`Invalid store entry in relocation manifest for "${relocationId}".`);
    }
  }

  return obj as RelocationManifest;
}

/**
 * 一键回滚一次已执行的项目会话搬迁：
 * 根据 `<storageRoot>/relocation-backups/<relocationId>/manifest.json` 恢复所有源目录，
 * 并清除新建目标目录或恢复被覆盖前的原目标目录。
 */
export async function rollbackSessionRelocation(
  relocationId: string,
  storageRoot: string,
): Promise<{ restoredStores: number; oldPath: string; newPath: string }> {
  const trimmedId = relocationId.trim();
  if (!trimmedId || /[/\\]|\.\.|\0/u.test(trimmedId)) {
    throw new Error(`Invalid relocation ID: "${relocationId}".`);
  }

  const backupsRoot = join(resolve(storageRoot), RELOCATION_BACKUPS_DIR);
  const backupDir = join(backupsRoot, trimmedId);
  assertPathWithin(backupsRoot, backupDir, 'Relocation backup directory');

  const manifestPath = join(backupDir, MANIFEST_FILENAME);
  let manifestRaw: string;
  try {
    manifestRaw = await readFile(manifestPath, 'utf8');
  } catch {
    throw new Error(`Relocation backup not found for "${trimmedId}".`);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(manifestRaw);
  } catch {
    throw new Error(`Corrupted relocation manifest JSON for "${trimmedId}".`);
  }

  const manifest = parseManifest(parsedJson, trimmedId);
  if (manifest.rolledBack === true) {
    throw new Error(`Relocation "${trimmedId}" has already been rolled back.`);
  }

  // 回滚前先校验所有备份目录完整存在，避免部分恢复
  for (const entry of manifest.stores) {
    const sourceBackupAbs = join(backupDir, entry.sourceBackupSubdir);
    assertPathWithin(backupDir, sourceBackupAbs, 'Source backup path');
    if (!(await pathExists(sourceBackupAbs))) {
      throw new Error(
        `Missing source backup directory for ${storeDisplayName(entry.store)}: ${sourceBackupAbs}`,
      );
    }
    if (entry.existedTarget) {
      if (!entry.targetBackupSubdir) {
        throw new Error(
          `Missing target backup reference for overwritten ${storeDisplayName(entry.store)} store.`,
        );
      }
      const targetBackupAbs = join(backupDir, entry.targetBackupSubdir);
      assertPathWithin(backupDir, targetBackupAbs, 'Target backup path');
      if (!(await pathExists(targetBackupAbs))) {
        throw new Error(
          `Missing target backup directory for ${storeDisplayName(entry.store)}: ${targetBackupAbs}`,
        );
      }
    }
  }

  const stageToken = `${trimmedId}-${randomUUID().slice(0, 8)}`;
  let restoredStores = 0;
  for (const entry of manifest.stores) {
    await restoreStoreEntryFromBackup(backupDir, entry, stageToken);
    restoredStores += 1;
  }

  const updatedManifest: RelocationManifest = {
    ...manifest,
    rolledBack: true,
    rolledBackAt: Date.now(),
  };
  await writeFile(manifestPath, `${JSON.stringify(updatedManifest, null, 2)}\n`, 'utf8');

  return {
    restoredStores,
    oldPath: manifest.oldPath,
    newPath: manifest.newPath,
  };
}
