/**
 * 宿主层确定性验证证明包（Verification Proof Bundle）与本地安全护栏：
 * - 完全由确定性宿主代码执行校验，绝不轻信 AI 口头汇报；
 * - 1. `.circleignore` 敏感文件硬屏蔽（防止 `.env`、私钥、凭证在跨人 @ 场景下泄漏）；
 * - 2. 门禁受保护路径防篡改检查（改动 `.oxlintrc*`、`tsconfig*`、`.gitlab-ci.yml`、`AGENTS.md` 等自动标红并禁止 L3 自动提 MR）；
 * - 3. Red -> Green 反假绿自动化验证（在未修复基线上先跑复现测试必须 FAIL，再在修复 Worktree 上跑必须 PASS）；
 * - 4. 探针命令真实退出码存证与 SHA-256 签名。
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  CircleProbeResult,
  CircleRepoProbes,
  CircleTrustLevel,
  CircleVerificationProof,
} from '@harness-deck/shared';

const execFileAsync = promisify(execFile);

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

function interpolateTestCommand(template: string, testTarget: string): string {
  return template.replaceAll('{testFile}', testTarget).replaceAll('{testClass}', testTarget);
}

function signProofPayload(payload: Omit<CircleVerificationProof, 'signature'>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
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
 * - Red -> Green 反假绿检查（提供 `baseDir` + `testTarget` + `probes.singleTest` 时自动跑双态）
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
      const redRun = await runner({ command: cmd, cwd: params.baseDir });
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
