/**
 * 宿主层确定性验证证明包（Verification Proof Bundle）与本地安全护栏：
 * - 完全由确定性宿主代码执行校验，绝不轻信 AI 口头汇报；
 * - 1. `.circleignore` 敏感文件硬屏蔽（防止 `.env`、私钥、凭证在跨人 @ 场景下泄漏）；
 * - 2. 门禁受保护路径防篡改检查（改动 `.oxlintrc*`、`tsconfig*`、`.gitlab-ci.yml`、`AGENTS.md` 等自动标红并禁止 L3 自动提 MR）；
 * - 3. Red -> Green 反假绿自动化验证（在未修复基线上先跑复现测试必须 FAIL，再在修复 Worktree 上跑必须 PASS）；
 * - 4. 探针命令真实退出码存证与 SHA-256 签名。
 */
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  CircleProbeResult,
  CircleRepoProbes,
  CircleTrustLevel,
  CircleVerificationProof,
} from '@harness-deck/shared';

const execFileAsync = promisify(execFile);

const MAX_DIFF_PREVIEW_CHARS = 20_000;
const MAX_UNTRACKED_FILE_BYTES = 64 * 1024;

export const DEFAULT_CIRCLE_IGNORE_PATTERNS: readonly string[] = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  'id_rsa*',
  'id_ed25519*',
  'secrets/**',
  '.git/config',
];

export const DEFAULT_PROTECTED_GUARDRAIL_PATHS: readonly string[] = [
  '.oxlintrc*',
  '.eslintrc*',
  'eslint.config.*',
  'tsconfig*.json',
  '.gitlab-ci.yml',
  '.github/**',
  'AGENTS.md',
  'oxlint-plugins/**',
  'vitest.config.*',
  'jest.config.*',
];

function globToRegex(pattern: string): RegExp {
  const clean = pattern.replace(/\\/gu, '/').replace(/^\/+/u, '').trim();
  const escaped = clean
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*\*/gu, '__DOUBLE_STAR__')
    .replace(/\*/gu, '[^/]*')
    .replace(/__DOUBLE_STAR__/gu, '.*');
  return new RegExp(`^(?:.*/)?${escaped}(?:/.*)?$`, 'iu');
}

export function matchesAnyPathPattern(filePath: string, patterns: readonly string[]): boolean {
  const normalized = filePath.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/^\/+/u, '');
  return patterns.some((pattern) => globToRegex(pattern).test(normalized));
}

/** 校验某个本地路径是否命中 `.circleignore` 敏感文件硬屏蔽规则。 */
export function isSensitivePathIgnored(
  filePath: string,
  extraPatterns: readonly string[] = [],
): boolean {
  return matchesAnyPathPattern(filePath, [...DEFAULT_CIRCLE_IGNORE_PATTERNS, ...extraPatterns]);
}

/** 检测本次改动文件列表中是否触碰了任何受保护的门禁/配置文件。 */
export function detectTouchedProtectedPaths(
  changedFiles: readonly string[],
  protectedPaths: readonly string[] = [],
): readonly string[] {
  const combined = protectedPaths.length > 0 ? protectedPaths : DEFAULT_PROTECTED_GUARDRAIL_PATHS;
  return changedFiles.filter((file) => matchesAnyPathPattern(file, combined));
}

/** 裁定某次交付是否满足 L3 自动推分支并创建 GitLab MR 的安全硬门槛。 */
export function canAutoCreateMr(proof: CircleVerificationProof, appliedLevel: CircleTrustLevel): boolean {
  if (appliedLevel !== 'L3') return false;
  if (proof.guardrailTouched) return false;
  if (proof.redGreenStatus === 'fake_green' || proof.redGreenStatus === 'failed') return false;
  return proof.probeResults.every((r) => r.passed);
}

export type ShellProbeRunner = (params: {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs?: number;
}) => Promise<{ readonly exitCode: number; readonly output: string; readonly durationMs: number }>;

export const defaultShellProbeRunner: ShellProbeRunner = async ({ command, cwd, timeoutMs = 120_000 }) => {
  const started = Date.now();
  const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const args = process.platform === 'win32' ? ['/c', command] : ['-lc', command];
  try {
    const { stdout, stderr } = await execFileAsync(shell, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
    });
    return {
      exitCode: 0,
      output: `${stdout}\n${stderr}`.trim().slice(-800),
      durationMs: Date.now() - started,
    };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    const exitCode = typeof e.code === 'number' ? e.code : 1;
    const output = `${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`.trim().slice(-800);
    return {
      exitCode,
      output,
      durationMs: Date.now() - started,
    };
  }
};

const SAFE_SHELL_TOKEN_RE = /^[a-zA-Z0-9._/@:-]+$/u;
const UNSAFE_WIN32_CMD_CHARS_RE = /[&|<>%^!";`\r\n\0]/u;

/** 仅对含 shell 特殊字符的测试目标做平台安全转义；Windows 下禁止 POSIX 单引号并拒绝 cmd.exe 元字符。 */
function quoteShellArg(value: string): string {
  if (value.includes('\0')) {
    throw new Error(`Unsafe test target containing null byte: ${value}`);
  }
  if (SAFE_SHELL_TOKEN_RE.test(value)) return value;
  if (process.platform === 'win32') {
    if (UNSAFE_WIN32_CMD_CHARS_RE.test(value)) {
      throw new Error(`Unsafe test target for Windows shell: ${value}`);
    }
    return `"${value}"`;
  }
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

function interpolateTestCommand(template: string, testTarget: string): string {
  const quoted = quoteShellArg(testTarget);
  return template.replaceAll('{testFile}', quoted).replaceAll('{testClass}', quoted);
}

function signProofPayload(payload: Omit<CircleVerificationProof, 'signature'>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
}

/** 临时基线 overlay：从 `baseDir` HEAD 派生的独立 git worktree，仅叠加新复现测试。 */
export interface BaselineTestOverlay {
  readonly baseDir: string;
  readonly tempRoot: string;
  readonly worktreeDir: string;
  readonly testTarget: string;
}

function normalizeRelativeTarget(testTarget: string, worktreeDir?: string): string {
  if (testTarget.includes('\0')) {
    throw new Error(`Invalid test target: ${testTarget}`);
  }
  const cleaned = testTarget.replace(/\\/gu, '/').replace(/^\/+/u, '');
  if (!cleaned || cleaned.split('/').includes('..') || /^[a-zA-Z]:/u.test(cleaned)) {
    throw new Error(`Invalid test target: ${testTarget}`);
  }
  if (worktreeDir) {
    const root = resolve(worktreeDir);
    const resolved = resolve(root, cleaned);
    const rel = relative(root, resolved);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`Invalid test target: ${testTarget}`);
    }
  }
  return cleaned;
}

/**
 * 创建临时 detached git worktree（指向 `baseDir` 的 HEAD），并仅把 Worktree 中的
 * `testTarget` 复现测试拷入该基线，使 Red 阶段在未修复代码上执行真实的新测试。
 * 任何步骤失败都会清理临时目录并抛错，由调用方回退到直接在 `baseDir` 执行。
 */
export function prepareBaselineTestOverlay(params: {
  readonly baseDir: string;
  readonly worktreeDir: string;
  readonly testTarget: string;
}): BaselineTestOverlay {
  const relTarget = normalizeRelativeTarget(params.testTarget, params.worktreeDir);
  const tempRoot = mkdtempSync(join(tmpdir(), 'halo-red-baseline-'));
  const worktreeDir = join(tempRoot, 'baseline');
  let worktreeAdded = false;
  try {
    execFileSync('git', ['-C', params.baseDir, 'worktree', 'add', '--detach', worktreeDir, 'HEAD'], {
      stdio: 'ignore',
      timeout: 30_000,
    });
    worktreeAdded = true;
    const sourceFile = join(params.worktreeDir, relTarget);
    const destFile = join(worktreeDir, relTarget);
    mkdirSync(dirname(destFile), { recursive: true });
    copyFileSync(sourceFile, destFile);
    return { baseDir: params.baseDir, tempRoot, worktreeDir, testTarget: relTarget };
  } catch (err) {
    if (worktreeAdded) {
      try {
        execFileSync('git', ['-C', params.baseDir, 'worktree', 'remove', '--force', '--', worktreeDir], {
          stdio: 'ignore',
          timeout: 30_000,
        });
      } catch {
        // 清理半成品 worktree 失败时继续删除临时目录，不掩盖原始异常。
      }
    }
    rmSync(tempRoot, { recursive: true, force: true });
    throw err;
  }
}

/** 异步版：创建临时 detached git worktree（指向 `baseDir` 的 HEAD）并拷入复现测试，不阻塞事件循环。 */
export async function prepareBaselineTestOverlayAsync(params: {
  readonly baseDir: string;
  readonly worktreeDir: string;
  readonly testTarget: string;
}): Promise<BaselineTestOverlay> {
  const relTarget = normalizeRelativeTarget(params.testTarget, params.worktreeDir);
  const tempRoot = await mkdtemp(join(tmpdir(), 'halo-red-baseline-'));
  const worktreeDir = join(tempRoot, 'baseline');
  let worktreeAdded = false;
  try {
    await execFileAsync('git', ['-C', params.baseDir, 'worktree', 'add', '--detach', worktreeDir, 'HEAD'], {
      timeout: 30_000,
    });
    worktreeAdded = true;
    const sourceFile = join(params.worktreeDir, relTarget);
    const destFile = join(worktreeDir, relTarget);
    await mkdir(dirname(destFile), { recursive: true });
    await copyFile(sourceFile, destFile);
    return { baseDir: params.baseDir, tempRoot, worktreeDir, testTarget: relTarget };
  } catch (err) {
    if (worktreeAdded) {
      await execFileAsync('git', ['-C', params.baseDir, 'worktree', 'remove', '--force', '--', worktreeDir], {
        timeout: 30_000,
      }).catch(() => undefined);
    }
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

/** 异步版：释放临时基线 worktree。 */
export async function cleanupBaselineOverlayAsync(overlay: BaselineTestOverlay): Promise<void> {
  try {
    await execFileAsync(
      'git',
      ['-C', overlay.baseDir, 'worktree', 'remove', '--force', '--', overlay.worktreeDir],
      { timeout: 30_000 },
    );
  } catch {
    // 清理失败不掩盖验证结果，继续移除临时目录。
  }
  await rm(overlay.tempRoot, { recursive: true, force: true }).catch(() => undefined);
}

/** 释放临时基线 worktree（先 `git worktree remove --force`，再删除临时根目录）。 */
export function cleanupBaselineOverlay(overlay: BaselineTestOverlay): void {
  try {
    execFileSync(
      'git',
      ['-C', overlay.baseDir, 'worktree', 'remove', '--force', '--', overlay.worktreeDir],
      {
        stdio: 'ignore',
        timeout: 30_000,
      },
    );
  } catch {
    // 清理失败不掩盖验证结果，继续移除临时目录。
  }
  try {
    rmSync(overlay.tempRoot, { recursive: true, force: true });
  } catch {
    // 忽略临时目录清理异常。
  }
}

export interface WorktreeGitDiff {
  readonly changedFiles: readonly string[];
  readonly additions: number;
  readonly deletions: number;
  readonly diffPreview: string;
}

/** `diff --git a/... b/...` 行中，解析出 b/ 侧目标路径。 */
function parseDiffHeaderPath(headerLine: string): string | undefined {
  const rest = headerLine.slice('diff --git '.length);
  const match = rest.match(/\s+b\/(.+)$/u);
  return match?.[1] ? normalizeGitPath(match[1]) : undefined;
}

/**
 * 按文件段落（`diff --git a/... b/...`）整段剔除命中 `.circleignore` 的敏感文件，
 * 确保 `.env` / 私钥 / 自定义忽略文件绝不进入 `diffPreview`、增删行数与 `changedFiles`。
 */
function filterIgnoredDiffSections(diff: string, isIgnored: (file: string) => boolean): string {
  if (!diff) return '';
  const sections: string[] = [];
  let current: string[] = [];
  let currentIgnored = false;
  let inHeader = false;
  const flush = () => {
    if (current.length > 0 && !currentIgnored) sections.push(current.join('\n'));
    current = [];
    currentIgnored = false;
  };
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush();
      inHeader = true;
      const headerPath = parseDiffHeaderPath(line);
      currentIgnored = Boolean(headerPath && isIgnored(headerPath));
    } else if (inHeader && (line.startsWith('+++ ') || line.startsWith('--- '))) {
      const p = normalizeGitPath(line.slice(4));
      if (p && p !== '/dev/null' && isIgnored(p)) currentIgnored = true;
      if (line.startsWith('+++ ')) inHeader = false;
    } else if (
      inHeader &&
      !line.startsWith('index ') &&
      !line.startsWith('new file') &&
      !line.startsWith('deleted file') &&
      !line.startsWith('old mode') &&
      !line.startsWith('new mode') &&
      !line.startsWith('similarity ') &&
      !line.startsWith('rename ') &&
      !line.startsWith('copy ')
    ) {
      inHeader = false;
    }
    current.push(line);
  }
  flush();
  return sections.join('\n');
}

function normalizeGitPath(rawPath: string): string {
  return rawPath.trim().replace(/^"/u, '').replace(/"$/u, '').replace(/\\/gu, '/').replace(/^\.\//u, '');
}

/** 统计 unified diff 中的增删行数及 `+++ b/` 路径。 */
function accumulateUnifiedDiff(
  diff: string,
  changed: Set<string>,
  isIgnored: (file: string) => boolean,
): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) {
      const p = normalizeGitPath(line.slice('+++ b/'.length));
      if (p && !isIgnored(p)) changed.add(p);
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      additions += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions += 1;
    }
  }
  return { additions, deletions };
}

/** 为新建的未跟踪文本文件构造 synthetic unified diff hunk。 */
async function buildUntrackedFileHunk(cwd: string, relPath: string): Promise<string | undefined> {
  const absPath = join(cwd, relPath);
  try {
    const info = await stat(absPath);
    if (info.size > MAX_UNTRACKED_FILE_BYTES) return undefined;
    const buffer = await readFile(absPath);
    if (buffer.includes(0)) return undefined;
    const lines = buffer.toString('utf8').replace(/\r\n/gu, '\n').split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    const lineCount = lines.length;
    return [
      `diff --git a/${relPath} b/${relPath}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${relPath}`,
      `@@ -0,0 +${lineCount === 0 ? 0 : 1},${lineCount} @@`,
      ...lines.map((line) => `+${line}`),
    ].join('\n');
  } catch {
    return undefined;
  }
}

/**
 * 采集 Worktree 的真实 git 改动（含未跟踪的新建文件）：
 * - `git status --porcelain -uall` 覆盖已跟踪修改与全部新建文件，并按 `.circleignore` 屏蔽敏感文件；
 * - `git diff --unified=2` 提供已跟踪改动，另为文本新建文件拼接 synthetic unified diff，
 *   使新增回归测试准确计入 `changedFiles`、`additions` 与 `diffPreview`。
 */
export async function collectWorktreeGitDiff(
  cwd: string,
  extraIgnorePatterns: readonly string[] = [],
): Promise<WorktreeGitDiff> {
  const isIgnored = (file: string) => isSensitivePathIgnored(file, extraIgnorePatterns);
  const changed = new Set<string>();
  const untracked: string[] = [];

  const { stdout: statusOut } = await execFileAsync(
    'git',
    ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'],
    {
      cwd,
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  for (const line of statusOut.split('\n')) {
    if (line.length < 4) continue;
    const xy = line.slice(0, 2);
    let rawPath = line.slice(3);
    const arrow = rawPath.lastIndexOf(' -> ');
    if (arrow >= 0) rawPath = rawPath.slice(arrow + 4);
    const relPath = normalizeGitPath(rawPath);
    if (!relPath || relPath.endsWith('/') || isIgnored(relPath)) continue;
    changed.add(relPath);
    if (xy.includes('?')) untracked.push(relPath);
  }

  let trackedDiff = '';
  try {
    const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--unified=2'], {
      cwd,
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    trackedDiff = stdout;
  } catch {
    try {
      const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', 'diff', '--unified=2'], {
        cwd,
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      trackedDiff = stdout;
    } catch {
      trackedDiff = '';
    }
  }
  trackedDiff = filterIgnoredDiffSections(trackedDiff, isIgnored);
  const trackedStats = accumulateUnifiedDiff(trackedDiff, changed, isIgnored);

  const syntheticHunks: string[] = [];
  const hunkResults = await Promise.all(untracked.map((relPath) => buildUntrackedFileHunk(cwd, relPath)));
  for (const hunk of hunkResults) {
    if (!hunk) continue;
    syntheticHunks.push(hunk);
    const stats = accumulateUnifiedDiff(hunk, changed, isIgnored);
    trackedStats.additions += stats.additions;
    trackedStats.deletions += stats.deletions;
  }

  const diffPreview = [trackedDiff, ...syntheticHunks].filter(Boolean).join('\n').slice(0, MAX_DIFF_PREVIEW_CHARS);
  return {
    changedFiles: [...changed].sort(),
    additions: trackedStats.additions,
    deletions: trackedStats.deletions,
    diffPreview,
  };
}

export interface RunDeterministicVerificationParams {
  readonly worktreeDir: string;
  /** 若提供未修复基线目录与 `testTarget`，宿主将执行完整的 Red -> Green 反假绿校验。 */
  readonly baseDir?: string;
  readonly testTarget?: string;
  readonly changedFiles: readonly string[];
  readonly protectedPaths?: readonly string[];
  readonly probes?: CircleRepoProbes;
  readonly runner?: ShellProbeRunner;
  readonly now?: () => number;
}

/**
 * 在 Worktree 上执行确定性验证并签发 `CircleVerificationProof`：
 * - 门禁防篡改检查
 * - Red -> Green 反假绿检查（提供 `baseDir` + `testTarget` + `probes.singleTest` 时自动跑双态；
 *   真实磁盘仓库下自动创建仅叠加新测试的临时基线 worktree，避免测试文件本身造成假绿）
 * - 路由表声明的 typecheck / lint / build / fullTest 探针
 */
export async function runDeterministicVerification(
  params: RunDeterministicVerificationParams,
): Promise<CircleVerificationProof> {
  const runner = params.runner ?? defaultShellProbeRunner;
  const now = params.now ?? (() => Date.now());
  const touchedProtectedPaths = detectTouchedProtectedPaths(params.changedFiles, params.protectedPaths);
  const guardrailTouched = touchedProtectedPaths.length > 0;

  let redGreenStatus: CircleVerificationProof['redGreenStatus'] = 'skipped';
  let redExitCode: number | undefined;
  let redSnippet: string | undefined;
  let greenExitCode: number | undefined;
  let greenSnippet: string | undefined;

  if (params.testTarget && params.probes?.singleTest) {
    const cmd = interpolateTestCommand(params.probes.singleTest, params.testTarget);
    if (params.baseDir) {
      let redCwd = params.baseDir;
      let overlay: BaselineTestOverlay | undefined;
      const canUseOverlay =
        params.runner === undefined &&
        existsSync(params.baseDir) &&
        existsSync(join(params.worktreeDir, params.testTarget)) &&
        params.baseDir !== params.worktreeDir;
      if (canUseOverlay) {
        try {
          overlay = await prepareBaselineTestOverlayAsync({
            baseDir: params.baseDir,
            worktreeDir: params.worktreeDir,
            testTarget: params.testTarget,
          });
          redCwd = overlay.worktreeDir;
        } catch {
          overlay = undefined;
          redCwd = params.baseDir;
        }
      }

      let redRun: Awaited<ReturnType<ShellProbeRunner>>;
      try {
        redRun = await runner({ command: cmd, cwd: redCwd });
      } finally {
        if (overlay) await cleanupBaselineOverlayAsync(overlay);
      }
      redExitCode = redRun.exitCode;
      redSnippet = redRun.output.slice(0, 300);

      const greenRun = await runner({ command: cmd, cwd: params.worktreeDir });
      greenExitCode = greenRun.exitCode;
      greenSnippet = greenRun.output.slice(0, 300);

      if (redRun.exitCode === 0) {
        // 关键反假绿拦截：新测试在未修复的旧代码上居然通过了！
        redGreenStatus = 'fake_green';
      } else if (greenRun.exitCode === 0) {
        redGreenStatus = 'passed';
      } else {
        redGreenStatus = 'failed';
      }
    } else {
      const greenRun = await runner({ command: cmd, cwd: params.worktreeDir });
      greenExitCode = greenRun.exitCode;
      greenSnippet = greenRun.output.slice(0, 300);
      redGreenStatus = greenRun.exitCode === 0 ? 'passed' : 'failed';
    }
  }

  const probeResults: CircleProbeResult[] = [];
  const probes = params.probes ?? {};
  const entries: readonly (readonly [string, string | undefined])[] = [
    ['typecheck', probes.typecheck],
    ['lint', probes.lint],
    ['build', probes.build],
    ['fullTest', probes.fullTest],
  ];

  for (const [name, command] of entries) {
    if (!command?.trim()) continue;
    const res = await runner({ command, cwd: params.worktreeDir });
    probeResults.push({
      name,
      command,
      exitCode: res.exitCode,
      passed: res.exitCode === 0,
      durationMs: res.durationMs,
      ...(res.output ? { outputSnippet: res.output.slice(0, 300) } : {}),
    });
  }

  const unsigned: Omit<CircleVerificationProof, 'signature'> = {
    redGreenStatus,
    ...(params.testTarget ? { testTarget: params.testTarget } : {}),
    ...(redExitCode !== undefined ? { redExitCode } : {}),
    ...(redSnippet !== undefined ? { redSnippet } : {}),
    ...(greenExitCode !== undefined ? { greenExitCode } : {}),
    ...(greenSnippet !== undefined ? { greenSnippet } : {}),
    guardrailTouched,
    touchedProtectedPaths,
    probeResults,
    verifiedAt: now(),
  };

  return {
    ...unsigned,
    signature: signProofPayload(unsigned),
  };
}
