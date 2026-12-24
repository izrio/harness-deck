/**
 * 底层配置：内置智能体按优先级排序（Claude Code、Codex 排第一、第二，其余 DeepSeek、Pi、CodeBuddy、OpenCode、Antigravity、ZCode 依次排列），
 * 加上设置 `harnessDeck.backends` 里的 ACP 代理。
 * 设置里和内置项 id 相同的一项覆盖内置项（例如改成完整路径），其余追加在后面。
 * 纯函数，便于测试；extension.ts 负责读设置。
 */
import { basename } from 'node:path';
import { backendCapabilities, type BackendView } from '@harness-deck/shared';
import type { BackendProfile } from './types.ts';

/** 设置里一项 ACP 底层的原始值（用户手写，逐项校验）。 */
export interface AcpProfileSetting {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly command?: unknown;
  readonly args?: unknown;
  readonly env?: unknown;
  readonly installHint?: unknown;
  readonly singleSession?: unknown;
  readonly driver?: unknown;
  readonly instanceId?: unknown;
}

/** 底层驱动（接入协议）。旧数据没有 driver 时回退到 kind。 */
export function profileDriver(profile: BackendProfile): import('./types.ts').BackendDriver {
  return profile.driver ?? profile.kind;
}

/** 账号实例标识。旧数据没有 instanceId 时回退到 id（历史会话按 id 保存）。 */
export function profileInstanceId(profile: BackendProfile): string {
  return profile.instanceId ?? profile.id;
}

/** 内置底层 DeepSeek（dsh，DeepSeek Harness）。id 保持 dsh：会话、标签等按 id 保存。 */
export const DSH_PROFILE: BackendProfile = { id: 'dsh', kind: 'dsh', name: 'DeepSeek' };
/** 内置底层 ZCode（智谱 Z.ai，通过 `zcode app-server --stdio` 接入）。 */
export const ZCODE_PROFILE: Extract<BackendProfile, { kind: 'zcode' }> = { id: 'zcode', kind: 'zcode', name: 'ZCode' };
/** 内置底层 Claude Code（Anthropic，通过 `claude -p --input-format stream-json --output-format stream-json` 原生接入）。 */
export const CLAUDE_PROFILE: Extract<BackendProfile, { kind: 'claude' }> = { id: 'claude', kind: 'claude', name: 'Claude Code' };
/** 内置底层 Pi（通过 `pi --mode rpc` 原生接入）。 */
export const PI_PROFILE: Extract<BackendProfile, { kind: 'pi' }> = { id: 'pi', kind: 'pi', name: 'Pi' };
/** 内置底层 OpenAI Codex（通过 `codex app-server --listen stdio://` 原生接入）。 */
export const CODEX_PROFILE: Extract<BackendProfile, { kind: 'codex' }> = { id: 'codex', kind: 'codex', name: 'Codex' };
/** 内置底层腾讯 CodeBuddy（通过 `codebuddy -p --input-format stream-json --output-format stream-json` 原生接入）。 */
export const CODEBUDDY_PROFILE: Extract<BackendProfile, { kind: 'codebuddy' }> = { id: 'codebuddy', kind: 'codebuddy', name: 'CodeBuddy' };

type AcpProfile = Extract<BackendProfile, { kind: 'acp' }>;

export type BuiltinHintId =
  | 'claude'
  | 'claude-sign-in'
  | 'codex'
  | 'codex-sign-in'
  | 'pi'
  | 'pi-sign-in'
  | 'codebuddy'
  | 'codebuddy-sign-in'
  | 'opencode'
  | 'opencode-sign-in'
  | 'antigravity'
  | 'antigravity-sign-in'
  | 'zcode'
  | 'zcode-sign-in';

/**
 * 内置的智能体（原生 Claude Code / Codex / Pi / CodeBuddy / ZCode 与内置 ACP 代理）。
 * 排序约定：Claude Code 第一、Codex 第二，其余依次排在后面（DeepSeek 在 parseProfiles 中排在 Codex 之后）。
 * 不放在设置的默认值里：用户改过 `harnessDeck.backends` 后，设置的默认值就不再生效，新加的内置项会看不到。
 * @param hint - 安装与登录提示的文案（Host 侧 i18n）。
 */
export function builtinProfiles(hint: (id: BuiltinHintId) => string): BackendProfile[] {
  return [
    // Claude Code 原生通过 `claude -p` 流式 JSON 协议接入
    { ...CLAUDE_PROFILE, installHint: hint('claude'), signInHint: hint('claude-sign-in') },
    // OpenAI Codex 原生通过 `codex app-server --listen stdio://` JSON-RPC 双向协议接入
    { ...CODEX_PROFILE, installHint: hint('codex'), signInHint: hint('codex-sign-in') },
    // Pi 原生通过 `pi --mode rpc` NDJSON 双向协议接入
    { ...PI_PROFILE, installHint: hint('pi'), signInHint: hint('pi-sign-in') },
    // CodeBuddy 原生通过 `codebuddy -p` 流式 JSON 协议接入（按会话独立进程，支持多开并发）
    { ...CODEBUDDY_PROFILE, installHint: hint('codebuddy'), signInHint: hint('codebuddy-sign-in') },
    // OpenCode 原生内置 ACP 子命令（opencode acp）
    { id: 'opencode', kind: 'acp', name: 'OpenCode', command: 'opencode', args: ['acp'], env: {}, installHint: hint('opencode'), signInHint: hint('opencode-sign-in') },
    // Google Antigravity 原生内置 ACP 子命令（agy acp --process-per-session 按会话隔离 worker 进程）
    { id: 'antigravity', kind: 'acp', name: 'Antigravity', command: 'agy', args: ['acp', '--process-per-session'], env: {}, installHint: hint('antigravity'), signInHint: hint('antigravity-sign-in') },
    // 智谱 ZCode 原生通过 `zcode app-server --stdio` 专有协议接入
    { ...ZCODE_PROFILE, installHint: hint('zcode'), signInHint: hint('zcode-sign-in') },
  ];
}

/** 排在 DeepSeek (dsh) 之前的高优先级内置运行时（固定第一、第二位）。 */
const PRIORITY_BUILTIN_IDS: readonly string[] = [CLAUDE_PROFILE.id, CODEX_PROFILE.id];

/**
 * 解析设置里的 ACP 底层。缺少名称或命令的项跳过；id 默认取名称，重复时只保留第一个。
 * @param log - 跳过的项写日志。
 * @param builtins - 内置的智能体：Claude Code、Codex 排在最前，随后是 DeepSeek 与其余内置项；ACP 项在 id 和设置里某一项相同时用设置里的那项（位置不变）。
 */
export function parseProfiles(raw: unknown, log: (line: string) => void = () => undefined, builtins: readonly BackendProfile[] = []): BackendProfile[] {
  const fromSettings = parseSettings(raw, log);
  const overrides = new Map(fromSettings.map((p) => [p.id, p]));
  const builtinIds = new Set(builtins.map((p) => p.id));
  const resolvedBuiltins = builtins.map((builtin) => {
    if (builtin.kind !== 'acp') return builtin;
    const override = overrides.get(builtin.id);
    // 覆盖时没写安装提示，沿用内置的
    if (!override) return builtin;
    return {
      ...override,
      ...(override.installHint || !builtin.installHint ? {} : { installHint: builtin.installHint }),
      // 代理本身的限制：覆盖命令路径时沿用，除非明确写了 false
      ...(override.singleSession === undefined && builtin.singleSession ? { singleSession: true } : {}),
      ...(builtin.signInHint ? { signInHint: builtin.signInHint } : {}),
    };
  });
  const prioritySet = new Set(PRIORITY_BUILTIN_IDS);
  const leading = PRIORITY_BUILTIN_IDS
    .map((id) => resolvedBuiltins.find((p) => p.id === id))
    .filter((p): p is BackendProfile => p !== undefined);
  const trailing = resolvedBuiltins.filter((p) => !prioritySet.has(p.id) && p.id !== DSH_PROFILE.id);
  return [
    ...leading,
    DSH_PROFILE,
    ...trailing,
    ...fromSettings.filter((p) => !builtinIds.has(p.id)),
  ];
}

const RESERVED_NATIVE_IDS = new Set<string>(['dsh', 'zcode', 'claude', 'pi', 'codex', 'codebuddy']);

function parseSettings(raw: unknown, log: (line: string) => void): AcpProfile[] {
  const profiles: AcpProfile[] = [];
  const seen = new Set<string>(RESERVED_NATIVE_IDS);
  for (const item of Array.isArray(raw) ? (raw as AcpProfileSetting[]) : []) {
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    const command = typeof item?.command === 'string' ? item.command.trim() : '';
    if (!name || !command) {
      log(`底层配置缺少 name 或 command，已跳过：${JSON.stringify(item)}`);
      continue;
    }
    const rawId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : name;
    const normalizedId = rawId.toLowerCase().replace(/[^a-z0-9._-]+/gu, '-');
    const requestedInstance =
      typeof item.instanceId === 'string' && item.instanceId.trim()
        ? item.instanceId.trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, '-')
        : undefined;
    const id = requestedInstance ?? normalizedId;
    if (seen.has(id)) {
      log(`底层配置的 id 重复（${id}），已跳过后面的一项`);
      continue;
    }
    seen.add(id);
    const args = Array.isArray(item.args) ? item.args.filter((a): a is string => typeof a === 'string') : [];
    const env =
      item.env && typeof item.env === 'object' && !Array.isArray(item.env)
        ? Object.fromEntries(Object.entries(item.env as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'))
        : {};
    profiles.push({
      id,
      driver: 'acp',
      instanceId: id,
      kind: 'acp',
      name,
      command,
      args,
      env,
      ...(typeof item.installHint === 'string' && item.installHint.trim() ? { installHint: item.installHint.trim() } : {}),
      ...(typeof item.singleSession === 'boolean' ? { singleSession: item.singleSession } : {}),
    });
  }
  return profiles;
}

/** 内置底层对应的 npm 包名（用于设置页点击安装、卸载、切换版本）。 */
export const BACKEND_NPM_PACKAGES: Readonly<Record<string, string>> = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  dsh: '@deepseek-ai/dsh',
  pi: '@earendil-works/pi-coding-agent',
  codebuddy: '@tencent-ai/codebuddy-code',
  opencode: 'opencode-ai',
  zcode: 'zcode-app-cli',
};

const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/u;

/** 从安装提示命令中提取 npm 包名（支持 `npm install -g`、`pnpm add -g`、`yarn global add`、`bun add -g`、`npx`）。 */
export function inferNpmPackageFromHint(installHint?: string): string | undefined {
  if (!installHint) return undefined;
  const patterns = [
    /\bnpm\s+(?:install|i|add)\s+(?:-[^\s]+\s+)*(?:-g|--global)\s+(?:-[^\s]+\s+)*([^\s"'`;|&-][^\s"'`;|&]*)/iu,
    /\b(?:pnpm|bun)\s+(?:add|install|i)\s+(?:-[^\s]+\s+)*(?:-g|--global)\s+(?:-[^\s]+\s+)*([^\s"'`;|&-][^\s"'`;|&]*)/iu,
    /\byarn\s+global\s+add\s+(?:-[^\s]+\s+)*([^\s"'`;|&-][^\s"'`;|&]*)/iu,
    /\bnpx\s+(?:-[^\s]+\s+)*([^\s"'`;|&-][^\s"'`;|&]*)/iu,
  ];
  for (const re of patterns) {
    const match = re.exec(installHint);
    const raw = match?.[1]?.trim();
    if (!raw || raw.startsWith('-')) continue;
    // 去掉包名末尾可能带的版本后缀（保留 scoped 包开头的 `@scope/`）
    const atIndex = raw.startsWith('@') ? raw.indexOf('@', 1) : raw.indexOf('@');
    const pkg = (atIndex > 0 ? raw.slice(0, atIndex) : raw).replace(/[.,;:!?。，；：！？]+$/u, '');
    if (NPM_PACKAGE_NAME_RE.test(pkg)) return pkg;
  }
  return undefined;
}

/** 查找某个底层 id 对应的 npm 包名。 */
export function npmPackageFor(id: string): string | undefined {
  return BACKEND_NPM_PACKAGES[id];
}

/** 查找某个底层配置对应的 npm 包名（优先内置映射，其次从自定义 ACP 代理的 installHint 自动提取）。 */
export function npmPackageForProfile(profile: BackendProfile): string | undefined {
  return BACKEND_NPM_PACKAGES[profile.id] ?? (profile.kind !== 'dsh' ? inferNpmPackageFromHint(profile.installHint) : undefined);
}

/** 查找某个底层在 npm 包 `.bin/` 目录中期望的可执行文件名（不含平台扩展名）。 */
export function preferredBinNamesFor(profile: BackendProfile): readonly string[] {
  switch (profile.kind) {
    case 'claude':
      return ['claude'];
    case 'codex':
      return ['codex'];
    case 'dsh':
      return ['dsh'];
    case 'pi':
      return ['pi'];
    case 'codebuddy':
      return ['codebuddy', 'cbc'];
    case 'zcode':
      return ['zcode'];
    case 'acp': {
      const stem = basename(profile.command.trim()).replace(/\.(?:cmd|exe|bat|ps1)$/iu, '');
      return stem ? [stem] : [];
    }
  }
}

/** 内置底层对应的原生安装/更新能力（非 npm 包，如 Google Antigravity CLI `agy`）。 */
export const BACKEND_NATIVE_INSTALLERS: Readonly<Record<string, 'install-only' | 'install-and-update'>> = {
  antigravity: 'install-and-update',
};

/** 查找某个底层 id 是否支持原生一键安装/更新。 */
export function nativeInstallerFor(id: string): 'install-only' | 'install-and-update' | undefined {
  return BACKEND_NATIVE_INSTALLERS[id];
}

/** 内置底层的安装命令（供复制和提示）。 */
const INSTALL_COMMANDS: Readonly<Record<string, string>> = {
  claude: 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
  dsh: 'npm install -g @deepseek-ai/dsh',
  pi: 'npm install -g @earendil-works/pi-coding-agent',
  codebuddy: 'npm install -g @tencent-ai/codebuddy-code',
  opencode: 'npm install -g opencode-ai',
  zcode: 'npm install -g zcode-app-cli',
};

function installCommandFor(id: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (id === 'antigravity') {
    return platform === 'win32'
      ? 'irm https://antigravity.google/cli/install.ps1 | iex'
      : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
  }
  return INSTALL_COMMANDS[id];
}

export interface ProfileViewMeta {
  readonly available?: boolean;
  readonly npmOwned?: boolean;
  readonly managedVersion?: boolean;
  readonly version?: string;
  readonly versions?: readonly string[];
  readonly versionsLoading?: boolean;
  readonly versionsError?: string;
  readonly busy?: 'installing' | 'uninstalling' | 'switching' | 'updating' | 'restoring';
  readonly builtinIds?: ReadonlySet<string>;
  readonly overriddenIds?: ReadonlySet<string>;
}

/** 规范化自定义或覆盖智能体的 id。 */
export function normalizeProfileId(rawId: string): string {
  return rawId.trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, '-');
}

export interface UpsertProfileInput {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly installHint?: string;
  readonly singleSession?: boolean;
}

/** 把新增或编辑后的智能体写回 `harnessDeck.backends` 数组（纯函数，保留其他项顺序）。 */
export function upsertBackendSetting(raw: unknown, input: UpsertProfileInput): AcpProfileSetting[] {
  const list = Array.isArray(raw) ? raw.filter((item): item is AcpProfileSetting => Boolean(item && typeof item === 'object')) : [];
  const rawId = normalizeProfileId(input.id || input.name) || 'custom-agent';
  // dsh / zcode / claude / pi 为内置非 ACP 底层保留 id，避免新增自定义 ACP 代理时被 parseProfiles 跳过
  const id = RESERVED_NATIVE_IDS.has(rawId) ? `${rawId}-acp` : rawId;
  const entry: AcpProfileSetting = {
    id,
    name: input.name.trim(),
    command: input.command.trim(),
    args: input.args.map((a) => a.trim()).filter(Boolean),
    env: Object.fromEntries(Object.entries(input.env).filter(([k]) => k.trim().length > 0)),
    ...(input.installHint?.trim() ? { installHint: input.installHint.trim() } : {}),
    ...(input.singleSession !== undefined ? { singleSession: input.singleSession } : {}),
  };
  let replaced = false;
  const next = list.map((item) => {
    const itemName = typeof item.name === 'string' ? item.name : '';
    const itemId = normalizeProfileId(typeof item.id === 'string' && item.id.trim() ? item.id : itemName);
    if (itemId === id) {
      replaced = true;
      return entry;
    }
    return item;
  });
  return replaced ? next : [...next, entry];
}

/** 从 `harnessDeck.backends` 数组里移除指定 id 的自定义/覆盖项。 */
export function deleteBackendSetting(raw: unknown, id: string): AcpProfileSetting[] {
  const target = normalizeProfileId(id);
  const list = Array.isArray(raw) ? raw.filter((item): item is AcpProfileSetting => Boolean(item && typeof item === 'object')) : [];
  return list.filter((item) => {
    const itemName = typeof item.name === 'string' ? item.name : '';
    const itemId = normalizeProfileId(typeof item.id === 'string' && item.id.trim() ? item.id : itemName);
    return itemId !== target;
  });
}

/**
 * 界面上的一项底层。
 * @param meta - 本机安装状态、版本、版本列表及操作状态。
 */
export function profileView(profile: BackendProfile, meta?: ProfileViewMeta | boolean): BackendView {
  const info: ProfileViewMeta = typeof meta === 'boolean' ? { available: meta } : (meta ?? {});
  const installCommand = installCommandFor(profile.id);
  const npmPackage = npmPackageForProfile(profile);
  const nativeInstaller = BACKEND_NATIVE_INSTALLERS[profile.id];
  const isBuiltin = info.builtinIds ? info.builtinIds.has(profile.id) : profile.kind !== 'acp';
  const isOverridden = info.overriddenIds?.has(profile.id) ?? false;
  const isCustom = profile.kind === 'acp' && !isBuiltin;
  return {
    id: profile.id,
    name: profile.name,
    kind: profile.kind,
    driver: profileDriver(profile),
    instanceId: profileInstanceId(profile),
    capabilities: backendCapabilities(profile),
    ...(isBuiltin ? { builtin: true } : {}),
    ...(isCustom ? { custom: true } : {}),
    ...(isOverridden ? { overridden: true } : {}),
    ...(profile.kind === 'acp'
      ? {
          command: [profile.command, ...profile.args].join(' '),
          executable: profile.command,
          args: profile.args,
          env: profile.env,
          ...(profile.singleSession !== undefined ? { singleSession: profile.singleSession } : {}),
        }
      : {}),
    ...(info.available !== undefined ? { available: info.available } : {}),
    ...(info.npmOwned !== undefined ? { npmOwned: info.npmOwned } : {}),
    ...(info.managedVersion ? { managedVersion: true } : {}),
    ...(info.version ? { version: info.version } : {}),
    ...(npmPackage ? { npmPackage } : {}),
    ...(nativeInstaller ? { nativeInstaller } : {}),
    ...(info.versions !== undefined ? { versions: info.versions } : {}),
    ...(info.versionsLoading ? { versionsLoading: true } : {}),
    ...(info.versionsError ? { versionsError: info.versionsError } : {}),
    ...(info.busy ? { busy: info.busy } : {}),
    ...(installCommand ? { installCommand } : {}),
    ...(profile.kind !== 'dsh' && profile.installHint && !installCommand ? { installHint: profile.installHint } : {}),
  };
}
