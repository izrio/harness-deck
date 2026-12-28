/**
 * 底层能力描述符：把「这个底层支持什么」集中在一处，界面只读结果，不再按 id / kind 判断功能。
 *
 * 事实来源：`packages/extension/README.md` 的「不同底层的差别」与各控制器的实现。
 * 新增底层时在这里补一条；权限档位不在这里——它随会话由底层下发（`PermissionState.options`）。
 */
import type {
  BackendAccountCapability,
  BackendCapabilities,
  BackendProtocolCapability,
  QuotaProviderId,
} from './viewModel.ts';

/** 判断能力时需要的底层信息；`BackendView`、`BackendProfile` 都能直接传进来。 */
export interface BackendCapabilityInput {
  readonly id: string;
  readonly kind?: string;
  readonly name?: string;
  readonly command?: string;
  readonly executable?: string;
}

const THREE_PROTOCOLS: BackendProtocolCapability = {
  kind: 'supported',
  protocols: ['openai-chat', 'openai-responses', 'anthropic'],
};
const ANTHROPIC_ONLY: BackendProtocolCapability = { kind: 'supported', protocols: ['anthropic'] };
const OPENAI_CHAT: BackendProtocolCapability = { kind: 'supported', protocols: ['openai-chat'] };
const OPENAI_RESPONSES_CHAT: BackendProtocolCapability = {
  kind: 'supported',
  protocols: ['openai-responses', 'openai-chat'],
};
const ACCOUNT_ONLY: BackendProtocolCapability = { kind: 'account-only' };

const ACCOUNT_SINGLE_ACP: BackendAccountCapability = {
  supported: true,
  multiAccount: false,
  isolation: 'single',
  loginKind: 'acp-auth',
};

const ACCOUNT_DSH: BackendAccountCapability = {
  supported: true,
  multiAccount: true,
  isolation: 'api-key',
  loginKind: 'api-key',
};

const ACCOUNT_CLAUDE: BackendAccountCapability = {
  supported: true,
  multiAccount: true,
  isolation: 'config-dir',
  loginKind: 'terminal',
  supportsQuota: true,
  supportsSessionIsolation: true,
};

const ACCOUNT_CODEX: BackendAccountCapability = {
  supported: true,
  multiAccount: true,
  isolation: 'config-dir',
  loginKind: 'oauth-cli',
  supportsSessionIsolation: true,
};

const ACCOUNT_PI: BackendAccountCapability = {
  supported: true,
  multiAccount: true,
  isolation: 'config-dir',
  loginKind: 'terminal',
  supportsSessionIsolation: true,
};

const ACCOUNT_CODEBUDDY: BackendAccountCapability = {
  supported: true,
  multiAccount: true,
  isolation: 'config-dir',
  loginKind: 'terminal',
  supportsRegion: true,
  supportsQuota: true,
  supportsCheckin: true,
  supportsSessionIsolation: true,
};

const ACCOUNT_OPENCODE: BackendAccountCapability = {
  supported: true,
  multiAccount: true,
  isolation: 'config-dir',
  loginKind: 'terminal',
  supportsSessionIsolation: true,
};

const ACCOUNT_ANTIGRAVITY: BackendAccountCapability = {
  supported: true,
  multiAccount: true,
  isolation: 'config-dir',
  loginKind: 'oauth-cli',
  supportsQuota: true,
  supportsSessionIsolation: true,
};

const ACCOUNT_ZCODE: BackendAccountCapability = {
  supported: true,
  multiAccount: false,
  isolation: 'single',
  loginKind: 'terminal',
};

/** 所有底层都有的基础能力。 */
const BASIC: BackendCapabilities = {
  protocols: THREE_PROTOCOLS,
  account: ACCOUNT_SINGLE_ACP,
  webUi: false,
  apiKeySetup: false,
  approvalHint: false,
  steer: false,
  turnChanges: false,
  subagents: false,
  questions: false,
  goal: false,
  images: true,
  rollback: 'none',
  compact: 'dynamic',
  worktree: true,
  orchestration: true,
};

/** dsh（DeepSeek Harness）：功能最全。 */
const DSH: BackendCapabilities = {
  ...BASIC,
  account: ACCOUNT_DSH,
  webUi: true,
  apiKeySetup: true,
  approvalHint: true,
  steer: true,
  turnChanges: true,
  subagents: true,
  questions: true,
  goal: true,
  rollback: 'files',
  compact: 'native',
};

/** ZCode：原生协议，支持消息插队、提问卡片与上下文压缩。 */
const ZCODE: BackendCapabilities = { ...BASIC, account: ACCOUNT_ZCODE, steer: true, questions: true, compact: 'native' };

/** Pi：原生 RPC，支持运行中 `steer` 插队与原生 `compact` 上下文压缩。 */
const PI: BackendCapabilities = {
  ...BASIC,
  account: ACCOUNT_PI,
  steer: true,
  compact: 'native',
  bindingAliases: ['oh-my-pi'],
};

/** Claude Code：原生 stream-json，支持订阅额度查询与 `/compact` 上下文压缩。 */
const CLAUDE: BackendCapabilities = {
  ...BASIC,
  protocols: ANTHROPIC_ONLY,
  account: ACCOUNT_CLAUDE,
  quota: 'claude',
  compact: 'native',
};

/** Codex：原生 app-server，支持 OpenAI Responses/Chat、运行中插队、提问卡片、子代理与原生线程压缩。 */
const CODEX: BackendCapabilities = {
  ...BASIC,
  protocols: OPENAI_RESPONSES_CHAT,
  account: ACCOUNT_CODEX,
  steer: true,
  questions: true,
  subagents: true,
  compact: 'native',
};

/** CodeBuddy：原生 stream-json，支持 OpenAI Chat、多会话并发、子代理调用、订阅额度与 `/compact` 压缩。 */
const CODEBUDDY: BackendCapabilities = {
  ...BASIC,
  protocols: OPENAI_CHAT,
  account: ACCOUNT_CODEBUDDY,
  quota: 'codebuddy',
  subagents: true,
  compact: 'native',
};

function baseFor(kind: string | undefined): BackendCapabilities {
  switch (kind) {
    case 'dsh':
      return DSH;
    case 'zcode':
      return ZCODE;
    case 'claude':
      return CLAUDE;
    case 'pi':
      return PI;
    case 'codex':
      return CODEX;
    case 'codebuddy':
      return CODEBUDDY;
    default:
      return BASIC;
  }
}

/** 按 id / 名称 / 命令识别已知底层；未知 ACP 代理按现有启发式判断协议。 */
function protocolFor(input: BackendCapabilityInput): BackendProtocolCapability {
  const id = input.id.toLowerCase();
  if (input.kind === 'dsh' || id === 'dsh') return THREE_PROTOCOLS;
  if (input.kind === 'zcode' || id === 'zcode') return THREE_PROTOCOLS;
  if (input.kind === 'claude' || id === 'claude') return ANTHROPIC_ONLY;
  if (input.kind === 'pi' || id === 'pi' || id === 'oh-my-pi') return THREE_PROTOCOLS;
  if (input.kind === 'codex' || id === 'codex') return OPENAI_RESPONSES_CHAT;
  if (input.kind === 'codebuddy' || id === 'codebuddy') return OPENAI_CHAT;
  if (id === 'opencode') return THREE_PROTOCOLS;
  if (id === 'antigravity') return ACCOUNT_ONLY;

  const hint = `${id} ${input.name ?? ''} ${input.executable ?? ''} ${input.command ?? ''}`.toLowerCase();
  if (/\b(cursor|antigravity|agy|gemini|kimi[-_\s]?code|kimi[-_\s]?cli)\b/iu.test(hint)) return ACCOUNT_ONLY;
  if (/\bcodex\b/iu.test(hint)) return OPENAI_RESPONSES_CHAT;
  if (/\bclaude\b/iu.test(hint)) return ANTHROPIC_ONLY;
  return THREE_PROTOCOLS;
}

/** 取命令首个 token 的文件名：`/usr/local/bin/agy acp` → `agy`，`claude.exe` → `claude`。 */
function commandBin(command: string | undefined): string {
  const head = command?.trim().split(/\s+/u)[0] ?? '';
  return (head.split(/[\\/]/u).pop() ?? '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/iu, '');
}

/** 哪些底层能查订阅额度：Claude、Antigravity、CodeBuddy（自定义 ACP 按命令名识别）。 */
function quotaFor(input: BackendCapabilityInput): QuotaProviderId | undefined {
  if (input.kind === 'claude') return 'claude';
  if (input.kind === 'codebuddy') return 'codebuddy';
  const id = input.id.toLowerCase();
  if (id === 'claude') return 'claude';
  if (id === 'antigravity') return 'antigravity';
  if (id === 'codebuddy') return 'codebuddy';
  if (input.kind !== 'acp') return undefined;
  const bin = commandBin(input.command ?? input.executable);
  if (bin === 'agy' || bin === 'antigravity') return 'antigravity';
  if (bin === 'claude') return 'claude';
  if (bin === 'codebuddy' || bin === 'cbc') return 'codebuddy';
  return undefined;
}

function accountFor(input: BackendCapabilityInput): BackendAccountCapability {
  const id = input.id.toLowerCase();
  if (input.kind === 'dsh' || id === 'dsh') return ACCOUNT_DSH;
  if (input.kind === 'claude' || id === 'claude') return ACCOUNT_CLAUDE;
  if (input.kind === 'codex' || id === 'codex') return ACCOUNT_CODEX;
  if (input.kind === 'pi' || id === 'pi' || id === 'oh-my-pi') return ACCOUNT_PI;
  if (input.kind === 'codebuddy' || id === 'codebuddy') return ACCOUNT_CODEBUDDY;
  if (input.kind === 'zcode' || id === 'zcode') return ACCOUNT_ZCODE;
  if (id === 'opencode') return ACCOUNT_OPENCODE;
  if (id === 'antigravity') return ACCOUNT_ANTIGRAVITY;
  const bin = commandBin(input.command ?? input.executable);
  if (bin === 'agy' || bin === 'antigravity') return ACCOUNT_ANTIGRAVITY;
  if (bin === 'opencode') return ACCOUNT_OPENCODE;
  if (bin === 'claude') return ACCOUNT_CLAUDE;
  if (bin === 'codex') return ACCOUNT_CODEX;
  if (bin === 'codebuddy' || bin === 'cbc') return ACCOUNT_CODEBUDDY;
  if (bin === 'pi' || bin === 'omp') return ACCOUNT_PI;
  return ACCOUNT_SINGLE_ACP;
}

const ID_OVERRIDES: Readonly<Record<string, Partial<BackendCapabilities>>> = {
  dsh: DSH,
  zcode: ZCODE,
  claude: CLAUDE,
  pi: PI,
  'oh-my-pi': PI,
  codex: CODEX,
  codebuddy: CODEBUDDY,
  opencode: { protocols: THREE_PROTOCOLS, account: ACCOUNT_OPENCODE },
  antigravity: { protocols: ACCOUNT_ONLY, account: ACCOUNT_ANTIGRAVITY, quota: 'antigravity' },
};

/**
 * 解析一个底层的能力。已知的 id / kind 用固定描述符，其余 ACP 代理按命令与名称推断协议，
 * 功能默认按「基础能力」处理，避免把 dsh 专属功能误给别的底层。
 */
export function backendCapabilities(input: BackendCapabilityInput): BackendCapabilities {
  const base = baseFor(input.kind);
  const override = ID_OVERRIDES[input.id.toLowerCase()];
  const quota = quotaFor(input);
  return {
    ...base,
    ...override,
    protocols: protocolFor(input),
    account: accountFor(input),
    editableProfile: input.kind === 'acp',
    ...(quota ? { quota } : {}),
  };
}

/** 判断某个底层的 id（含能力描述符声明的别名）是否命中服务商绑定列表。 */
export function matchesBackendBinding(input: BackendCapabilityInput, boundIds: readonly string[]): boolean {
  if (boundIds.includes(input.id)) return true;
  const aliases = backendCapabilities(input).bindingAliases;
  return Boolean(aliases?.some((alias) => boundIds.includes(alias)));
}
