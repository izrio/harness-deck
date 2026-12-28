/**
 * 跨底层多回合 Git 检查点管理器（P0-3）：
 * - 通过临时 `GIT_INDEX_FILE` + `git write-tree` + `git commit-tree` 把每回合工作区快照写入隐藏引用
 *   `refs/harness-deck/checkpoints/<sessionKey>/turn-<seq>`，绝不触碰用户真实的暂存区（`.git/index`）与提交历史。
 * - 支持任意底层（dsh / Claude / Codex / Pi / ZCode / CodeBuddy / ACP）在 Git 仓库里多回合回滚；
 * - 回滚前自动写入安全备份 `refs/harness-deck/backups/<sessionKey>/<ts>`，避免误操作丢代码。
 */
import { execFile } from 'node:child_process';
import { copyFile, lstat, realpath, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 15_000;
const REF_PREFIX = 'refs/harness-deck/checkpoints';
const BACKUP_PREFIX = 'refs/harness-deck/backups';
const MAX_CHECKPOINTS_PER_SESSION = 30;
const MAX_BACKUPS_PER_SESSION = 20;

export function sanitizeCheckpointSessionId(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9._-]/gu, '_').slice(0, 80);
  return safe || 'session';
}

function checkpointRef(sessionId: string, turnSeq: number): string {
  return `${REF_PREFIX}/${sanitizeCheckpointSessionId(sessionId)}/turn-${turnSeq}`;
}

async function git(
  cwd: string,
  args: readonly string[],
  envExtra?: Readonly<Record<string, string>>,
): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, '-c', 'core.quotepath=false', ...args], {
    timeout: TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    env: envExtra ? { ...process.env, ...envExtra } : process.env,
  });
  return stdout;
}

async function gitWithStdin(
  cwd: string,
  args: readonly string[],
  stdinData: string,
  envExtra?: Readonly<Record<string, string>>,
): Promise<string> {
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const child = execFile(
      'git',
      ['-C', cwd, '-c', 'core.quotepath=false', ...args],
      {
        timeout: TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        env: envExtra ? { ...process.env, ...envExtra } : process.env,
      },
      (error, stdout) => {
        if (error) rejectPromise(error);
        else resolvePromise(stdout);
      },
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(stdinData, 'utf8');
  });
}

async function resolveGitRoot(cwd: string): Promise<{ readonly root: string; readonly gitDir: string } | undefined> {
  try {
    const out = await git(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir']);
    const lines = out.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
    const root = lines[0];
    const gitDir = lines[1];
    if (!root || !gitDir) return undefined;
    return { root, gitDir };
  } catch {
    return undefined;
  }
}

async function pruneOldRefs(root: string, sessionId: string): Promise<void> {
  const safeId = sanitizeCheckpointSessionId(sessionId);
  const ckptPrefix = `${REF_PREFIX}/${safeId}/`;
  const backupPrefix = `${BACKUP_PREFIX}/${safeId}/`;
  try {
    const out = await git(root, ['for-each-ref', '--format=%(refname)', ckptPrefix, backupPrefix]);
    const ckpts: { readonly ref: string; readonly turn: number }[] = [];
    const backups: { readonly ref: string; readonly ts: number }[] = [];

    for (const rawLine of out.split(/\r?\n/u)) {
      const ref = rawLine.trim();
      if (!ref) continue;
      if (ref.startsWith(ckptPrefix)) {
        const m = /\/turn-(\d+)$/u.exec(ref);
        if (m?.[1]) ckpts.push({ ref, turn: Number.parseInt(m[1], 10) });
      } else if (ref.startsWith(backupPrefix)) {
        const m = /\/(\d+)$/u.exec(ref);
        backups.push({ ref, ts: m?.[1] ? Number.parseInt(m[1], 10) : 0 });
      }
    }

    const toDelete: string[] = [];
    if (ckpts.length > MAX_CHECKPOINTS_PER_SESSION) {
      ckpts.sort((a, b) => a.turn - b.turn);
      const excess = ckpts.length - MAX_CHECKPOINTS_PER_SESSION;
      for (let i = 0; i < excess; i += 1) {
        toDelete.push(ckpts[i]!.ref);
      }
    }
    if (backups.length > MAX_BACKUPS_PER_SESSION) {
      backups.sort((a, b) => a.ts - b.ts);
      const excess = backups.length - MAX_BACKUPS_PER_SESSION;
      for (let i = 0; i < excess; i += 1) {
        toDelete.push(backups[i]!.ref);
      }
    }

    if (toDelete.length > 0) {
      const commands = toDelete.map((ref) => `delete ${ref}`).join('\n') + '\n';
      await gitWithStdin(root, ['update-ref', '--stdin'], commands);
    }
  } catch {
    // pruning is best-effort
  }
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** 验证 delta 路径与祖先目录不通过符号链接逃逸仓库根目录。 */
async function ensureSafeDeltaPath(
  repoRoot: string,
  resolvedRoot: string,
  realRoot: string,
  rel: string,
): Promise<{ readonly safe: boolean; readonly fullPath: string }> {
  const fullPath = resolve(resolvedRoot, rel);
  if (!isInsideRoot(resolvedRoot, fullPath)) {
    return { safe: false, fullPath };
  }
  let parent = dirname(fullPath);
  while (parent !== resolvedRoot && isInsideRoot(resolvedRoot, parent)) {
    const parentInfo = await lstat(parent).catch(() => undefined);
    if (parentInfo?.isSymbolicLink()) {
      const resolvedLink = await realpath(parent).catch(() => undefined);
      if (!resolvedLink || (!isInsideRoot(realRoot, resolvedLink) && resolvedLink !== realRoot)) {
        return { safe: false, fullPath };
      }
    } else if (parentInfo && !parentInfo.isDirectory()) {
      await rm(parent, { force: true }).catch(() => undefined);
    }
    const nextParent = dirname(parent);
    if (nextParent === parent) break;
    parent = nextParent;
  }
  // Ignore unused warning on repoRoot while keeping parameter readable
  void repoRoot;
  return { safe: true, fullPath };
}

/** 使用隔离的临时索引将当前工作区（含未跟踪文件，遵循 .gitignore）打包为 commit 对象。 */
async function snapshotWorkingTreeToRef(
  root: string,
  gitDir: string,
  ref: string,
  message: string,
): Promise<string> {
  const tempIndex = join(tmpdir(), `hd-ckpt-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.idx`);
  try {
    await copyFile(join(gitDir, 'index'), tempIndex).catch(() => undefined);
    const env = { GIT_INDEX_FILE: tempIndex };
    await git(root, ['add', '-A'], env);
    const tree = (await git(root, ['write-tree'], env)).trim();
    const head = await git(root, ['rev-parse', '--verify', 'HEAD']).then((s) => s.trim()).catch(() => '');
    const commitArgs = head ? ['commit-tree', tree, '-p', head, '-m', message] : ['commit-tree', tree, '-m', message];
    const [cfgName, cfgEmail] = await Promise.all([
      git(root, ['config', '--get', 'user.name']).then((s) => s.trim()).catch(() => ''),
      git(root, ['config', '--get', 'user.email']).then((s) => s.trim()).catch(() => ''),
    ]);
    const fallbackName = cfgName || 'Halo Checkpoint';
    const fallbackEmail = cfgEmail || 'checkpoint@halo.local';
    const commitEnv: Record<string, string> = {
      ...env,
      ...(!process.env.GIT_AUTHOR_NAME?.trim() ? { GIT_AUTHOR_NAME: fallbackName } : {}),
      ...(!process.env.GIT_AUTHOR_EMAIL?.trim() ? { GIT_AUTHOR_EMAIL: fallbackEmail } : {}),
      ...(!process.env.GIT_COMMITTER_NAME?.trim() ? { GIT_COMMITTER_NAME: fallbackName } : {}),
      ...(!process.env.GIT_COMMITTER_EMAIL?.trim() ? { GIT_COMMITTER_EMAIL: fallbackEmail } : {}),
    };
    const commit = (await git(root, commitArgs, commitEnv)).trim();
    await git(root, ['update-ref', ref, commit]);
    return commit;
  } finally {
    await rm(tempIndex, { force: true }).catch(() => undefined);
  }
}

/** 记录某个会话在 `turnSeq` 时刻的工作区检查点；非 Git 仓库时静默返回 false。 */
export async function captureTurnCheckpoint(cwd: string, sessionId: string, turnSeq: number): Promise<boolean> {
  if (!sessionId || turnSeq < 1) return false;
  const repo = await resolveGitRoot(cwd);
  if (!repo) return false;
  try {
    await snapshotWorkingTreeToRef(
      repo.root,
      repo.gitDir,
      checkpointRef(sessionId, turnSeq),
      `harness-deck checkpoint ${sessionId} turn ${turnSeq}`,
    );
    await pruneOldRefs(repo.root, sessionId);
    return true;
  } catch {
    return false;
  }
}

/** 查询某个会话已记录的所有检查点回合序号（升序）。 */
export async function listTurnCheckpoints(cwd: string, sessionId: string): Promise<number[]> {
  if (!sessionId) return [];
  const repo = await resolveGitRoot(cwd);
  if (!repo) return [];
  const prefix = `${REF_PREFIX}/${sanitizeCheckpointSessionId(sessionId)}/`;
  try {
    const out = await git(repo.root, ['for-each-ref', '--format=%(refname)', prefix]);
    const turns: number[] = [];
    for (const line of out.split(/\r?\n/u)) {
      const m = /\/turn-(\d+)$/u.exec(line.trim());
      if (m?.[1]) {
        const n = Number.parseInt(m[1], 10);
        if (Number.isFinite(n) && n >= 1) turns.push(n);
      }
    }
    turns.sort((a, b) => a - b);
    return turns;
  } catch {
    return [];
  }
}

export interface RestoreCheckpointResult {
  readonly ok: boolean;
  readonly restoredFiles?: number;
  readonly removedFiles?: number;
  readonly backupRef?: string;
  readonly error?: string;
}

/** 将工作区精确回滚到指定回合的检查点（先留备份 ref，再还原目标树并清理该回合之后新增的文件）。 */
export async function restoreTurnCheckpoint(
  cwd: string,
  sessionId: string,
  turnSeq: number,
): Promise<RestoreCheckpointResult> {
  const repo = await resolveGitRoot(cwd);
  if (!repo) return { ok: false, error: 'not a git repository' };
  const targetRef = checkpointRef(sessionId, turnSeq);
  try {
    await git(repo.root, ['rev-parse', '--verify', targetRef]);
  } catch {
    return { ok: false, error: `checkpoint for turn ${turnSeq} not found` };
  }

  const backupRef = `${BACKUP_PREFIX}/${sanitizeCheckpointSessionId(sessionId)}/${Date.now()}`;
  const tempIndex = join(tmpdir(), `hd-restore-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.idx`);
  try {
    // 1. 先保存当前工作区为安全备份，避免误回滚丢改动
    await snapshotWorkingTreeToRef(repo.root, repo.gitDir, backupRef, `backup before rollback to turn ${turnSeq}`);

    // 2. 仅计算 backupRef -> targetRef 的增量差异路径，避免对全仓库每个文件执行 lstat/checkout
    const diffRaw = await git(repo.root, ['diff', '--no-renames', '--name-status', '-z', backupRef, targetRef]);
    const tokens = diffRaw.split('\0');
    const toRemove: string[] = [];
    const toRestore: string[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const status = tokens[i];
      if (!status) continue;
      const rel = tokens[i + 1];
      i += 1;
      if (!rel) continue;
      const code = status[0]?.toUpperCase();
      if (code === 'D') {
        toRemove.push(rel);
      } else {
        toRestore.push(rel);
      }
    }

    const resolvedRoot = resolve(repo.root);
    const realRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);

    for (const rel of toRemove) {
      const checked = await ensureSafeDeltaPath(repo.root, resolvedRoot, realRoot, rel);
      if (!checked.safe) continue;
      await rm(checked.fullPath, { force: true }).catch(() => undefined);
      // 逐级清理删除新增文件后遗留的空父目录
      let parent = dirname(checked.fullPath);
      while (resolve(parent) !== resolvedRoot && resolve(parent).startsWith(`${resolvedRoot}${sep}`)) {
        try {
          await rmdir(parent);
        } catch {
          break;
        }
        const nextParent = dirname(parent);
        if (nextParent === parent) break;
        parent = nextParent;
      }
    }

    // 2.5 仅对增量恢复路径及祖先目录做冲突与符号链接安全检查
    const safeToRestore: string[] = [];
    for (const rel of toRestore) {
      const checked = await ensureSafeDeltaPath(repo.root, resolvedRoot, realRoot, rel);
      if (!checked.safe) continue;
      const info = await lstat(checked.fullPath).catch(() => undefined);
      if (info?.isDirectory()) {
        await rm(checked.fullPath, { recursive: true, force: true }).catch(() => undefined);
      }
      safeToRestore.push(rel);
    }

    // 3. 用临时索引仅检出发生变化的增量文件（不破坏用户的 .git/index）
    if (safeToRestore.length > 0) {
      const env = { GIT_INDEX_FILE: tempIndex };
      await git(repo.root, ['read-tree', targetRef], env);
      await gitWithStdin(repo.root, ['checkout-index', '-f', '-z', '--stdin'], `${safeToRestore.join('\0')}\0`, env);
    }

    return {
      ok: true,
      restoredFiles: safeToRestore.length,
      removedFiles: toRemove.length,
      backupRef,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await rm(tempIndex, { force: true }).catch(() => undefined);
  }
}
