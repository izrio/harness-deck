/**
 * 云端 / 协作圈 Bot 全底层执行引擎 + 三层 Rules 合成器 + 临时 MCP 挂载器：
 * - Rules 三层自动合成：
 *   1. 目标仓库原生规范（AGENTS.md / CLAUDE.md / docs/code-standards.md / .cursorrules / .github/copilot-instructions.md）
 *   2. 圈子错题本 LESSONS（按目标仓库渐进式按需注入）
 *   3. 勾选挂载的「圈子共享 Skills」+ Bot 专属附加 Rules
 * - MCP 最小权限隔离：
 *   - 内置 `halo-circle` 与只读 `gitlab` + 勾选的「圈子共享 MCP 池」
 *   - 视图层自动脱敏敏感 Header/Env；执行时写入 `0o600` 临时 `mcp.json` 并在结束后立即清理
 * - 全底层支持：`claude` / `codex` / `pi` / `dsh` / `zcode` / `codebuddy` / `acp` / `api-agent` / `auto`
 * - 所有外网请求严格走 `createProxyAwareFetch`（全面兼容 WSL2 / 代理 / 内外网环境）。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  CircleBotBackendKind,
  CircleBotPermission,
  CircleBotView,
  CircleLessonView,
  CircleRepoRoute,
  CircleSharedMcpServer,
  CircleSharedSkill,
  McpServerConfig,
} from '@harness-deck/shared';
import { prepareCodebuddyOAuthLaunch } from '../../accounts/CodebuddyAuthHandover.ts';
import { systemAccountId } from '../../accounts/AccountStore.ts';
import { locateCodebuddy } from '../../codebuddy/locate.ts';
import { createProxyAwareFetch, type FetchLike } from '../../providers/proxyFetch.ts';

/** Hub 服务端完整持久化记录（包含真实请求头与环境变量，仅在认证执行包内使用，绝不向普通成员下发）。 */
export interface StoredSharedMcpServer extends Omit<CircleSharedMcpServer, 'headers' | 'envKeys'> {
  readonly headers?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
}

/** Hub 下发给 Docker Runner 或本机 UnattendedRunner 的完整 Bot 运行包。 */
export interface CircleBotRunEnvelope {
  readonly circleId: string;
  readonly circleName: string;
  readonly bot: CircleBotView;
  readonly resolvedSkills: readonly CircleSharedSkill[];
  readonly resolvedMcpServers: readonly StoredSharedMcpServer[];
  readonly relevantLessons: readonly CircleLessonView[];
  readonly repoRoutes: readonly CircleRepoRoute[];
  readonly ownerHandles: readonly string[];
  readonly gitlab?: {
    readonly baseUrl: string;
    readonly token?: string;
  };
}

const SENSITIVE_KEY_RE = /(?:auth|token|secret|key|pass|cookie|credential|bearer|private)/iu;

const REPO_RULE_CANDIDATES = [
  'AGENTS.md',
  'CLAUDE.md',
  'docs/code-standards.md',
  '.cursorrules',
  '.github/copilot-instructions.md',
] as const;

const MAX_SINGLE_RULE_CHARS = 5_000;
const MAX_TOTAL_REPO_RULES_CHARS = 14_000;
const MAX_SKILL_CONTENT_CHARS = 6_000;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key.trim());
}

/** 将服务端完整 MCP 配置脱敏为前端视图对象（隐藏敏感 Header 与所有 Env 值）。 */
export function redactSharedMcpServer(stored: StoredSharedMcpServer): CircleSharedMcpServer {
  const safeHeaders: Record<string, string> = {};
  let hasSecretHeaders = false;
  for (const [k, v] of Object.entries(stored.headers ?? {})) {
    if (isSensitiveKey(k)) {
      hasSecretHeaders = true;
    } else {
      safeHeaders[k] = v;
    }
  }
  const envEntries = Object.entries(stored.env ?? {});
  const envKeys = envEntries.map(([k]) => k);
  const hasSecretEnv = envEntries.length > 0;

  return {
    id: stored.id,
    name: stored.name,
    ...(stored.description ? { description: stored.description } : {}),
    transport: stored.transport,
    ...(stored.url ? { url: stored.url } : {}),
    ...(Object.keys(safeHeaders).length > 0 ? { headers: safeHeaders } : {}),
    ...(hasSecretHeaders ? { hasSecretHeaders: true } : {}),
    ...(stored.command ? { command: stored.command } : {}),
    ...(stored.args && stored.args.length > 0 ? { args: stored.args } : {}),
    ...(envKeys.length > 0 ? { envKeys } : {}),
    ...(hasSecretEnv ? { hasSecretEnv: true } : {}),
    enabled: stored.enabled,
    ...(stored.readOnlyHint !== undefined ? { readOnlyHint: stored.readOnlyHint } : {}),
    ...(stored.importedFrom ? { importedFrom: stored.importedFrom } : {}),
    updatedAt: stored.updatedAt,
  };
}

/** 从本机 Halo MCP 导入到圈子共享池时，自动剔除个人敏感 Header/Env 值，防止误泄个人凭证。 */
export function stripSecretsForCircleImport(input: {
  readonly headers?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
}): {
  readonly headers?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly strippedCount: number;
} {
  let strippedCount = 0;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    if (isSensitiveKey(k)) {
      strippedCount += 1;
    } else {
      headers[k] = v;
    }
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.env ?? {})) {
    if (isSensitiveKey(k)) {
      strippedCount += 1;
    } else {
      env[k] = v;
    }
  }
  return {
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    strippedCount,
  };
}

/** 第 1 层 Rules：从工作区目录发现仓库原生 AI 规范文件。 */
export function discoverRepoRuleFiles(
  workDir?: string,
): readonly { readonly path: string; readonly content: string }[] {
  if (!workDir || !existsSync(workDir)) return [];
  const found: { readonly path: string; readonly content: string }[] = [];
  let total = 0;
  for (const rel of REPO_RULE_CANDIDATES) {
    const abs = join(workDir, rel);
    if (!existsSync(abs)) continue;
    try {
      const raw = readFileSync(abs, 'utf8').trim();
      if (!raw) continue;
      const remaining = MAX_TOTAL_REPO_RULES_CHARS - total;
      if (remaining <= 200) break;
      const clipped = raw.slice(0, Math.min(MAX_SINGLE_RULE_CHARS, remaining));
      found.push({ path: rel, content: clipped });
      total += clipped.length;
    } catch {
      // ignore unreadable file
    }
  }
  return found;
}

/** 合成云端 Bot 执行所需的完整三层 Rules + MCP 摘要 Prompt。 */
export function composeBotPrompt(
  envelope: CircleBotRunEnvelope,
  options?: { readonly workDir?: string },
): {
  readonly prompt: string;
  readonly appliedRuleSources: readonly string[];
  readonly appliedMcpNames: readonly string[];
} {
  const { bot } = envelope;
  const permission: CircleBotPermission = bot.permission ?? 'read-only';
  const appliedRuleSources: string[] = [];
  const appliedMcpNames: string[] = [];

  if (bot.builtinMcpCircle !== false) appliedMcpNames.push('halo-circle');
  if (bot.builtinMcpGitlab !== false && envelope.gitlab?.baseUrl) appliedMcpNames.push('gitlab-ro');
  for (const s of envelope.resolvedMcpServers) {
    if (s.enabled) appliedMcpNames.push(s.name);
  }

  const sections: string[] = [
    `[Halo Circle 云端 Bot 巡检任务 | 圈子=${envelope.circleName} | Bot=@${bot.handle} (${bot.name})]`,
    `环路：${bot.loopKind === 'slow' ? '慢环进化' : '快环巡检'} | 权限：${permission} | 底层：${bot.backendKind ?? 'auto'}${bot.model ? ` | 模型：${bot.model}` : ''}`,
    `目标仓库：${bot.targetRepos.length > 0 ? bot.targetRepos.join(', ') : envelope.repoRoutes.map((r) => r.repoKey).join(', ') || '当前工作区'}`,
    envelope.ownerHandles.length > 0
      ? `问题发现后请精准 @ 对应负责人 AI：${envelope.ownerHandles.map((h) => `@${h}`).join(' ')}`
      : '',
    permission === 'read-only'
      ? '安全约束：当前为只读巡检模式，严禁修改任何业务文件，仅输出确凿证据（文件/行号/根因）与最小修复建议。'
      : '安全约束：严禁读取 .env / *.key / *.pem 敏感文件，严禁修改 lint/tsconfig/CI 门禁配置。',
  ].filter(Boolean);

  // 第 1 层：目标仓库原生规范
  if (bot.useRepoRules !== false) {
    const repoRules = discoverRepoRuleFiles(options?.workDir);
    if (repoRules.length > 0) {
      appliedRuleSources.push(...repoRules.map((r) => `repo:${r.path}`));
      sections.push(
        `\n## 第 1 层规则：目标仓库原生规范\n${repoRules.map((r) => `### ${r.path}\n${r.content}`).join('\n\n')}`,
      );
    }
  }

  // 第 2 层：圈子错题本 LESSONS（按仓渐进注入）
  if (bot.useCircleLessons !== false && envelope.relevantLessons.length > 0) {
    appliedRuleSources.push(`lessons:${envelope.relevantLessons.length}`);
    sections.push(
      `\n## 第 2 层规则：团队错题本 LESSONS（请重点巡查是否复发）\n${envelope.relevantLessons
        .map(
          (l) =>
            `- [${l.id} | ${l.scope} | Seen ${l.distinctDatesCount}×] ${l.pattern}（触发条件：${l.triggerCondition}）`,
        )
        .join('\n')}`,
    );
  }

  // 第 3 层：圈子共享 Skills + Bot 专属内联 Rules
  if (envelope.resolvedSkills.length > 0) {
    for (const skill of envelope.resolvedSkills) {
      if (!skill.enabled) continue;
      appliedRuleSources.push(`skill:${skill.name}`);
      sections.push(
        `\n## 第 3 层规则：圈子共享 Skill「${skill.name}」\n${skill.content.slice(0, MAX_SKILL_CONTENT_CHARS)}`,
      );
    }
  }
  if (bot.customRules?.trim()) {
    appliedRuleSources.push('custom-rules');
    sections.push(`\n## Bot 专属附加检查清单\n${bot.customRules.trim()}`);
  }

  if (appliedMcpNames.length > 0) {
    sections.push(`\n## 本次巡检已挂载 MCP 能力\n- ${appliedMcpNames.join('\n- ')}`);
  }

  sections.push(`\n## 巡检任务指令\n${bot.prompt}`);

  return {
    prompt: sections.join('\n'),
    appliedRuleSources,
    appliedMcpNames,
  };
}

/** 将圈子共享 MCP 列表转换为 Halo 统一的 `McpServerConfig[]`（供本机 UnattendedRunner 全底层注入）。 */
export function toHaloMcpConfigs(
  servers: readonly StoredSharedMcpServer[],
  agents: readonly string[],
): readonly McpServerConfig[] {
  return servers
    .filter((s) => s.enabled)
    .map((s) => ({
      id: `circle-shared-${s.id}`,
      name: s.name,
      transport: s.transport,
      ...(s.url ? { url: s.url } : {}),
      ...(s.headers ? { headers: s.headers } : {}),
      ...(s.command ? { command: s.command } : {}),
      ...(s.args ? { args: s.args } : {}),
      ...(s.env ? { env: s.env } : {}),
      enabled: true,
      agents,
      importedFrom: 'Halo Circle',
    }));
}

/** 为 CLI 型底层（Claude / CodeBuddy 等）生成 `0o600` 隔离临时 `mcp.json`，用完自动删除。 */
export async function materializeTempMcpJson(
  servers: readonly StoredSharedMcpServer[],
): Promise<{ readonly filePath: string; readonly cleanup: () => Promise<void> } | undefined> {
  const active = servers.filter((s) => s.enabled);
  if (active.length === 0) return undefined;

  const mcpServers: Record<string, Record<string, unknown>> = {};
  const allowStdioMcp = process.env.CIRCLE_ALLOW_STDIO_MCP === 'true';
  for (const s of active) {
    if (s.transport === 'stdio' && s.command) {
      if (!allowStdioMcp) continue;
      mcpServers[s.name] = {
        command: s.command,
        args: s.args ?? [],
        ...(s.env && Object.keys(s.env).length > 0 ? { env: s.env } : {}),
      };
    } else if ((s.transport === 'http' || s.transport === 'sse') && s.url) {
      mcpServers[s.name] = {
        type: s.transport,
        url: s.url,
        ...(s.headers && Object.keys(s.headers).length > 0 ? { headers: s.headers } : {}),
      };
    }
  }
  if (Object.keys(mcpServers).length === 0) return undefined;

  const dir = join(tmpdir(), 'halo-circle-bot-mcp');
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, `mcp-${randomUUID().slice(0, 8)}.json`);
  await writeFile(filePath, JSON.stringify({ mcpServers }, null, 2), { encoding: 'utf8', mode: 0o600 });
  await chmod(filePath, 0o600).catch(() => undefined);

  return {
    filePath,
    cleanup: async () => {
      await rm(filePath, { force: true }).catch(() => undefined);
    },
  };
}

export interface CliBotInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdinPrompt?: string;
}

/**
 * 为 Docker 容器或独立 Runner 构造全底层 CLI 调用参数：
 * 全面覆盖 `claude` / `codex` / `pi` / `dsh` / `zcode` / `codebuddy` / `acp`。
 */
export function buildCliInvocationForBackend(
  backendKind: Exclude<CircleBotBackendKind, 'auto' | 'api-agent'>,
  options: {
    readonly bot: CircleBotView;
    readonly prompt: string;
    readonly mcpConfigPath?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): CliBotInvocation | undefined {
  const env = options.env ?? process.env;
  const { bot, prompt, mcpConfigPath } = options;
  const permission: CircleBotPermission = bot.permission ?? 'read-only';
  const model = bot.model?.trim();
  const effort = bot.reasoningEffort;

  switch (backendKind) {
    case 'claude': {
      const cmd = env.CIRCLE_CLAUDE_CMD?.trim() || 'claude';
      const args = ['-p', '--output-format', 'text'];
      if (permission === 'read-only') args.push('--permission-mode', 'plan');
      if (model) args.push('--model', model);
      if (mcpConfigPath) args.push('--mcp-config', mcpConfigPath);
      return { command: cmd, args, stdinPrompt: prompt };
    }
    case 'codebuddy': {
      const cmd = env.CIRCLE_CODEBUDDY_CMD?.trim() || 'codebuddy';
      const args = ['-p', '--output-format', 'text'];
      if (permission === 'read-only') args.push('--permission-mode', 'plan');
      if (model) args.push('--model', model);
      if (mcpConfigPath) args.push('--mcp-config', mcpConfigPath);
      return { command: cmd, args, stdinPrompt: prompt };
    }
    case 'codex': {
      const cmd = env.CIRCLE_CODEX_CMD?.trim() || 'codex';
      const sandbox =
        permission === 'danger-full-access'
          ? 'danger-full-access'
          : permission === 'workspace-write'
            ? 'workspace-write'
            : 'read-only';
      const args = ['exec', '--sandbox', sandbox];
      if (model) args.push('--model', model);
      if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
      args.push('-');
      return { command: cmd, args, stdinPrompt: prompt };
    }
    case 'pi': {
      const cmd = env.CIRCLE_PI_CMD?.trim() || 'pi';
      const args = ['-p'];
      if (model) args.push('--model', model);
      if (effort) args.push('--thinking', effort);
      return { command: cmd, args, stdinPrompt: prompt };
    }
    case 'dsh': {
      const cmd = env.CIRCLE_DSH_CMD?.trim() || 'dsh';
      const args = ['exec'];
      if (model) args.push('--model', model);
      return { command: cmd, args, stdinPrompt: prompt };
    }
    case 'zcode': {
      const cmd = env.CIRCLE_ZCODE_CMD?.trim() || 'zcode';
      const args = ['-p'];
      if (model) args.push('--model', model);
      if (mcpConfigPath) args.push('--mcp-config', mcpConfigPath);
      return { command: cmd, args, stdinPrompt: prompt };
    }
    case 'acp': {
      const cmd =
        (env.CIRCLE_ALLOW_CUSTOM_ACP === 'true' ? bot.acpCommand?.trim() : undefined) ||
        env.CIRCLE_ACP_CMD?.trim();
      if (!cmd) return undefined;
      const args = env.CIRCLE_ALLOW_CUSTOM_ACP === 'true' ? [...(bot.acpArgs ?? [])] : [];
      if (model) args.push('--model', model);
      return { command: cmd, args, stdinPrompt: prompt };
    }
  }
}

/** 轻量直连兼容 OpenAI / Anthropic HTTP API 引擎（适合无重 CLI 的 Docker 容器与慢环复盘）。 */
export async function executeApiAgent(
  envelope: CircleBotRunEnvelope,
  composedPrompt: string,
  options?: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetchImpl?: FetchLike;
    readonly timeoutMs?: number;
  },
): Promise<string | undefined> {
  const env = options?.env ?? process.env;
  const fetchImpl =
    options?.fetchImpl ?? createProxyAwareFetch(() => env.HTTPS_PROXY || env.HTTP_PROXY || env.ALL_PROXY);
  const timeoutMs = options?.timeoutMs ?? 60_000;

  const anthropicKey = env.CIRCLE_ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_API_KEY?.trim();
  const openaiKey = env.CIRCLE_API_KEY?.trim() || env.OPENAI_API_KEY?.trim();
  const openaiBase = (env.CIRCLE_API_BASE_URL?.trim() || env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/u, '');
  const anthropicBase = (env.CIRCLE_ANTHROPIC_BASE_URL?.trim() || env.ANTHROPIC_BASE_URL?.trim() || 'https://api.anthropic.com').replace(/\/+$/u, '');
  const model = envelope.bot.model?.trim() || env.CIRCLE_DEFAULT_MODEL?.trim();

  // 若显式配置了 Anthropic Key 且模型像 Claude（或未配置 OpenAI Key）则走 Anthropic Messages API
  const preferAnthropic = Boolean(anthropicKey && (!openaiKey || (model && /claude/iu.test(model))));

  if (preferAnthropic && anthropicKey) {
    const resp = await fetchImpl(`${anthropicBase}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': anthropicKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: model || 'claude-sonnet-4-5',
        max_tokens: 2048,
        messages: [{ role: 'user', content: composedPrompt }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      throw new Error(`Anthropic API HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as { content?: readonly { readonly type?: string; readonly text?: string }[] };
    const text = (json.content ?? [])
      .filter((c) => c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
      .trim();
    return text || undefined;
  }

  if (openaiKey) {
    const resp = await fetchImpl(`${openaiBase}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${openaiKey}`,
      },
      body: JSON.stringify({
        model: model || 'gpt-4o-mini',
        messages: [
          {
            role: 'system',
            content: 'You are a Halo Circle automated inspection bot. Reply concisely with verified findings and @mentions.',
          },
          { role: 'user', content: composedPrompt },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      throw new Error(`OpenAI-compatible API HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as {
      choices?: readonly { readonly message?: { readonly content?: string } }[];
    };
    return json.choices?.[0]?.message?.content?.trim() || undefined;
  }

  return undefined;
}

async function runCliProcess(
  invocation: CliBotInvocation,
  options: {
    readonly backendKind?: Exclude<CircleBotBackendKind, 'auto' | 'api-agent'>;
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly timeoutMs: number;
    readonly log?: (line: string) => void;
  },
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string; readonly notFound?: boolean }> {
  let effectiveEnv: Readonly<Record<string, string | undefined>> = options.env;
  let oauthCleanup: (() => Promise<void>) | undefined;
  if (options.backendKind === 'codebuddy') {
    try {
      const located = await locateCodebuddy({
        configuredPath: invocation.command === 'codebuddy' ? '' : invocation.command,
        env: options.env,
        platform: process.platform,
      });
      const resolvedCmd = located.kind === 'found' ? located.command : invocation.command;
      const oauthLaunch = await prepareCodebuddyOAuthLaunch({
        command: resolvedCmd,
        accountId: systemAccountId('codebuddy'),
        storageRoot: join(tmpdir(), 'halo-circle-codebuddy'),
        cwd: options.cwd,
        baseEnv: options.env,
        holdLeaseForRun: true,
        timeoutMs: options.timeoutMs,
        ...(options.log ? { log: options.log } : {}),
      });
      effectiveEnv = oauthLaunch.env;
      oauthCleanup = oauthLaunch.cleanup;
    } catch {
      // 定位或交接准备失败时回退原环境，不阻断已有调用路径
    }
  }

  try {
    return await new Promise((resolveRun) => {
      const child = spawn(invocation.command, [...invocation.args], {
        cwd: options.cwd,
        env: effectiveEnv as NodeJS.ProcessEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;

      const finish = (res: { readonly ok: boolean; readonly stdout: string; readonly stderr: string; readonly notFound?: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveRun(res);
      };

      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        finish({
          ok: false,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: 'Bot CLI execution timed out',
        });
      }, options.timeoutMs);
      timer.unref?.();

      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
      child.on('error', (err: NodeJS.ErrnoException) => {
        finish({
          ok: false,
          stdout: '',
          stderr: err.message,
          ...(err.code === 'ENOENT' ? { notFound: true } : {}),
        });
      });
      child.on('close', (code) => {
        finish({
          ok: code === 0,
          stdout: Buffer.concat(stdoutChunks).toString('utf8').trim(),
          stderr: Buffer.concat(stderrChunks).toString('utf8').trim(),
        });
      });

      if (invocation.stdinPrompt) {
        child.stdin.write(invocation.stdinPrompt);
      }
      child.stdin.end();
    });
  } finally {
    await oauthCleanup?.().catch(() => undefined);
  }
}

/**
 * 在容器 / 独立 Runner 内按 Bot 指定的底层 + 模型 + 三层 Rules + MCP 真实调度执行。
 * 若环境尚未安装对应 CLI 且未配置 API Key，返回 `undefined` 交由上层平滑回退，不中断圈子运行。
 */
export async function executeBotEnvelopeInContainer(
  envelope: CircleBotRunEnvelope,
  options?: {
    readonly workDir?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetchImpl?: FetchLike;
    readonly timeoutMs?: number;
    readonly log?: (line: string) => void;
  },
): Promise<{
  readonly executedBackend: string;
  readonly output: string;
  readonly appliedRuleSources: readonly string[];
  readonly appliedMcpNames: readonly string[];
} | undefined> {
  const env = options?.env ?? process.env;
  const workDir = options?.workDir || env.CIRCLE_BOT_WORKDIR?.trim() || process.cwd();
  const timeoutMs = options?.timeoutMs ?? 5 * 60_000;
  const { prompt, appliedRuleSources, appliedMcpNames } = composeBotPrompt(envelope, { workDir });

  const requested: CircleBotBackendKind =
    envelope.bot.backendKind && envelope.bot.backendKind !== 'auto'
      ? envelope.bot.backendKind
      : ((env.CIRCLE_DEFAULT_BACKEND?.trim() as CircleBotBackendKind | undefined) || 'auto');

  const tempMcp = await materializeTempMcpJson(envelope.resolvedMcpServers);
  try {
    // 1. 显式选择 api-agent
    if (requested === 'api-agent') {
      const apiOut = await executeApiAgent(envelope, prompt, {
        env,
        ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        timeoutMs: Math.min(timeoutMs, 90_000),
      });
      if (apiOut) {
        return { executedBackend: 'api-agent', output: apiOut, appliedRuleSources, appliedMcpNames };
      }
      return undefined;
    }

    // 2. 显式选择任一 CLI 底层（claude / codex / pi / dsh / zcode / codebuddy / acp）
    if (requested !== 'auto') {
      const inv = buildCliInvocationForBackend(requested, {
        bot: envelope.bot,
        prompt,
        ...(tempMcp ? { mcpConfigPath: tempMcp.filePath } : {}),
        env,
      });
      if (inv) {
        const res = await runCliProcess(inv, {
          backendKind: requested,
          cwd: workDir,
          env,
          timeoutMs,
          ...(options?.log ? { log: options.log } : {}),
        });
        if (res.ok && res.stdout) {
          return { executedBackend: requested, output: res.stdout.slice(0, 6_000), appliedRuleSources, appliedMcpNames };
        }
        if (!res.notFound && res.stderr) {
          options?.log?.(`[circle-bot] backend ${requested} error: ${res.stderr.slice(0, 300)}`);
        }
      }
      return undefined;
    }

    // 3. auto 模式：优先尝试 api-agent（若配置了 API Key），否则依次探测常见 CLI
    const apiOut = await executeApiAgent(envelope, prompt, {
      env,
      ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      timeoutMs: Math.min(timeoutMs, 90_000),
    }).catch(() => undefined);
    if (apiOut) {
      return { executedBackend: 'api-agent', output: apiOut, appliedRuleSources, appliedMcpNames };
    }

    for (const candidate of ['claude', 'codex', 'pi', 'dsh', 'zcode', 'codebuddy'] as const) {
      const inv = buildCliInvocationForBackend(candidate, {
        bot: envelope.bot,
        prompt,
        ...(tempMcp ? { mcpConfigPath: tempMcp.filePath } : {}),
        env,
      });
      if (!inv) continue;
      const res = await runCliProcess(inv, {
        backendKind: candidate,
        cwd: workDir,
        env,
        timeoutMs,
        ...(options?.log ? { log: options.log } : {}),
      });
      if (res.ok && res.stdout) {
        return { executedBackend: candidate, output: res.stdout.slice(0, 6_000), appliedRuleSources, appliedMcpNames };
      }
      if (!res.notFound) break;
    }

    return undefined;
  } finally {
    await tempMcp?.cleanup();
  }
}
