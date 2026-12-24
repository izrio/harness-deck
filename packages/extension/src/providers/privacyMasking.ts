/**
 * 端侧可逆隐私脱敏引擎（On-Device Reversible Privacy Masking）：
 *
 * - 在请求发往上游模型服务商之前，将高敏凭据（API Key / Token / PEM 私钥 / JWT / 密码赋值）、
 *   邮箱、IPv4 地址与用户自定义敏感词替换为基于 HMAC-SHA256 的确定性占位符
 *   （`{{SECRET_<10hex>}}` / `{{EMAIL_<10hex>}}` / `{{IP_<10hex>}}` / `{{TERM_<10hex>}}`）。
 * - 同一会话内跨回合及进程重启后，只要 HMAC 密钥不变，相同原文始终映射为相同占位符，
 *   保持上游 Prompt Cache 命中率不被破坏。
 * - 响应返回（支持 JSON 载荷与跨 chunk 切分的 SSE 流式响应）时，利用内存双向映射表还原原始值，
 *   并在 `jsonStringSafe` 模式下正确转义换行/引号/反斜杠，避免多行 PEM 私钥破坏 SSE JSON 帧。
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type {
  PrivacyAuditEntry,
  PrivacyCategoryActions,
  PrivacyCategoryKey,
  PrivacyMaskAction,
  PrivacyMaskingConfig,
  PrivacyPreviewMatch,
  PrivacyPreviewResult,
} from '@harness-deck/shared';

export const PRIVACY_MASKING_CONFIG_KEY = 'harnessDeck.privacyMasking';
export const PRIVACY_MASKING_SECRET_KEY = 'harnessDeck.privacyMasking.hmacKey';

export const MAX_PRIVACY_TERMS = 200;
export const DEFAULT_MAX_MAPPING_ENTRIES = 4096;
export const DEFAULT_MAX_AUDIT_ENTRIES = 50;
const MAX_PREVIEW_HINTS = 6;

/** `{{SECRET_0123456789}}` 最大长度 21，预留至 24 字符作为流式前缀缓冲上限。 */
const MAX_PLACEHOLDER_BUFFER_LEN = 24;

export const DEFAULT_PRIVACY_CATEGORY_ACTIONS: PrivacyCategoryActions = {
  secrets: 'mask',
  emails: 'off',
  ips: 'off',
  custom: 'mask',
};

export const DEFAULT_PRIVACY_MASKING_CONFIG: PrivacyMaskingConfig = {
  enabled: false,
  maskSecrets: true,
  maskEmails: false,
  maskIps: false,
  customTerms: [],
  neverMask: [],
};

export type PrivacyMaskKind = 'SECRET' | 'EMAIL' | 'IP' | 'TERM';

export interface PrivacyMaskingEngineOptions {
  readonly config: PrivacyMaskingConfig;
  readonly hmacKey: string;
  /** 内存双向映射表最大条目数（LRU 淘汰），默认 4096。 */
  readonly maxEntries?: number;
}

export interface MaskTextResult {
  readonly text: string;
  readonly maskedCount: number;
}

export interface MaskJsonPayloadResult {
  readonly body: Buffer;
  readonly maskedCount: number;
  readonly mappings: ReadonlyMap<string, string>;
}

export interface EvaluateJsonPayloadResult {
  readonly body: Buffer;
  readonly maskedCount: number;
  readonly warnedCount: number;
  readonly blocked: boolean;
  readonly blockedCount: number;
  readonly blockedCategories: readonly PrivacyCategoryKey[];
  readonly blockedHints: readonly string[];
  readonly categories: readonly PrivacyCategoryKey[];
  readonly previewHints: readonly string[];
  readonly mappings: ReadonlyMap<string, string>;
}

export interface PreviewTextOptions {
  /**
   * 为 `true`（默认）时，即使 `config.enabled === false` 仍按各分类动作演算，
   * 方便用户在开启全局脱敏开关前通过实时沙盒验证规则效果。
   */
  readonly ignoreGlobalEnabled?: boolean;
}

export interface StreamingMaskRestorerOptions {
  /**
   * 为 `true` 时，在还原占位符内容时按 JSON 字符串内容规则转义引号、反斜杠、换行符与控制字符，
   * 用于直接处理原始 SSE `data: {...}` 帧，避免还原多行 PEM 私钥等值时破坏 JSON 解析。
   */
  readonly jsonStringSafe?: boolean;
}

const PLACEHOLDER_KINDS = ['SECRET_', 'EMAIL_', 'IP_', 'TERM_'] as const;
const PLACEHOLDER_GLOBAL_RE = /\{\{(?:SECRET|EMAIL|IP|TERM)_[0-9a-f]{10}\}\}/gu;
const PLACEHOLDER_SPLIT_RE = /(\{\{(?:SECRET|EMAIL|IP|TERM)_[0-9a-f]{10}\}\})/gu;
const PLACEHOLDER_EXACT_RE = /^\{\{(?:SECRET|EMAIL|IP|TERM)_[0-9a-f]{10}\}\}$/u;

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]+?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/gu;
const JWT_RE =
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/gu;
const SK_KEY_RE = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}/gu;
const GITHUB_TOKEN_RE = /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})/gu;
const AWS_ACCESS_KEY_RE = /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/gu;
const GOOGLE_API_KEY_RE = /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}/gu;
const SLACK_TOKEN_RE = /(?<![A-Za-z0-9_-])xox[baprs]-[0-9A-Za-z-]{10,}/gu;
const BEARER_TOKEN_RE = /(\bBearer[ \t]+)([A-Za-z0-9._~+/=-]{8,})/giu;
const DB_CONN_SECRET_RE =
  /((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis(?:s)?|amqp(?:s)?):\/\/[^:\s'"`/@]+:)([^@\s'"`]{3,})(@)/giu;

const KV_SECRET_RE =
  /((['"]?)\b[A-Za-z0-9_.-]*?(?:password|passwd|api[_-]?key|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key)\2[ \t]*[:=][ \t]*)(?:(['"])([^'"\r\n]{4,})\3|([^\s'",;(){}[\]<>`&]{4,}))/giu;

const EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9_%+-](?:[A-Za-z0-9._%+-]*[A-Za-z0-9_%+-])?@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9_-])/gu;

const IPV4_RE =
  /(?<![A-Za-z0-9._-])(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(?![A-Za-z0-9._-])/gu;

const EXCLUDED_IPS = new Set(['127.0.0.1', '0.0.0.0']);

const SAFE_UNQUOTED_KV_VALUES = new Set([
  'true',
  'false',
  'null',
  'none',
  'nil',
  'undefined',
  'string',
  'number',
  'boolean',
  'object',
  'any',
  'unknown',
  'void',
  'never',
  'optional',
  'required',
  'redacted',
]);

const ENV_REF_VALUE_RE = /^(?:process\.env\.|import\.meta\.env\.|os\.environ|env\.)/iu;

/** JSON 结构化元数据字段，脱敏遍历时绝不修改。 */
const PROTECTED_JSON_KEYS = new Set([
  'model',
  'role',
  'type',
  'id',
  'tool_use_id',
  'tool_call_id',
  'call_id',
  'name',
  'media_type',
  'mime_type',
  'mimeType',
  'stop_reason',
  'finish_reason',
  'object',
  'status',
  'signature',
  'encoding',
  'format',
  'anthropic_version',
  'previous_response_id',
  'service_tier',
  'tool_choice',
  'stop',
  'stop_sequences',
  'cache_control',
]);

/** 请求顶层结构定义字段（如工具 JSON Schema、输出格式 Schema），跳过遍历以免破坏结构。 */
const PROTECTED_ROOT_KEYS = new Set(['tools', 'response_format']);

function cleanTermList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_PRIVACY_TERMS) break;
  }
  return out;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function escapeJsonStringContent(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

function isBinaryMediaContainer(obj: Record<string, unknown>): boolean {
  if ('media_type' in obj || 'mime_type' in obj || 'mimeType' in obj) {
    return true;
  }
  const typeVal = obj.type;
  return typeVal === 'base64' || typeVal === 'image' || typeVal === 'audio' || typeVal === 'document';
}

function isLowerHex(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    const isHexAlpha = code >= 97 && code <= 102;
    if (!isDigit && !isHexAlpha) return false;
  }
  return true;
}

/**
 * 判断字符串 `s` 是否为占位符 `{{(SECRET|EMAIL|IP|TERM)_[0-9a-f]{10}}}` 的**严格真前缀**。
 * 完整占位符返回 `false`，确保完整占位符立即被替换输出而不会被滞留。
 */
function isPlaceholderStrictPrefix(s: string): boolean {
  if (s.length === 0 || s.length >= MAX_PLACEHOLDER_BUFFER_LEN) return false;
  if (s === '{' || s === '{{') return true;
  if (!s.startsWith('{{')) return false;
  const rest = s.slice(2);
  for (const prefix of PLACEHOLDER_KINDS) {
    if (prefix.startsWith(rest)) {
      return true;
    }
    if (rest.startsWith(prefix)) {
      const tail = rest.slice(prefix.length);
      if (tail.length <= 10) {
        return isLowerHex(tail);
      }
      if (tail.length === 11) {
        return isLowerHex(tail.slice(0, 10)) && tail.charCodeAt(10) === 125; // '}'
      }
      return false;
    }
  }
  return false;
}

function isPrivacyMaskAction(value: unknown): value is PrivacyMaskAction {
  return value === 'mask' || value === 'warn' || value === 'block' || value === 'off';
}

function kindToCategory(kind: PrivacyMaskKind): PrivacyCategoryKey {
  switch (kind) {
    case 'SECRET':
      return 'secrets';
    case 'EMAIL':
      return 'emails';
    case 'IP':
      return 'ips';
    case 'TERM':
      return 'custom';
  }
}

function overlapsClaimed(
  start: number,
  end: number,
  spans: ReadonlyArray<readonly [number, number]>,
): boolean {
  for (const [s, e] of spans) {
    if (start < e && end > s) return true;
  }
  return false;
}

/**
 * 解析并校验隐私脱敏各敏感类别的分级动作策略：
 * - 若 `config.actions` 存在，逐项校验 `secrets` / `emails` / `ips` / `custom` 是否为 `'mask' | 'warn' | 'block' | 'off'`；
 * - 缺失或非法项自动从旧版布尔开关（`maskSecrets` / `maskEmails` / `maskIps`）推导，`custom` 默认为 `'mask'`。
 */
export function resolvePrivacyCategoryActions(config: PrivacyMaskingConfig): PrivacyCategoryActions {
  const fallback: PrivacyCategoryActions = {
    secrets: config.maskSecrets ? 'mask' : 'off',
    emails: config.maskEmails ? 'mask' : 'off',
    ips: config.maskIps ? 'mask' : 'off',
    custom: 'mask',
  };
  const raw = config.actions as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fallback;
  }
  return {
    secrets: isPrivacyMaskAction(raw.secrets) ? raw.secrets : fallback.secrets,
    emails: isPrivacyMaskAction(raw.emails) ? raw.emails : fallback.emails,
    ips: isPrivacyMaskAction(raw.ips) ? raw.ips : fallback.ips,
    custom: isPrivacyMaskAction(raw.custom) ? raw.custom : fallback.custom,
  };
}

/**
 * 生成绝不泄露完整明文的安全脱敏提示（供审计流与沙盒预览展示）。
 *
 * - 短值（`<= 6` 字符）不暴露任何明文字符，返回 `*** (<len> chars)`；
 * - PEM 私钥仅返回 `PEM*** (<len> chars)`；
 * - 其余长值仅保留极短安全前缀（最多 4 字符且不超过总长的 1/4）并拼接 `*** (<len> chars)`。
 */
export function formatPrivacySafeHint(kind: PrivacyMaskKind, rawValue: string): string {
  const len = rawValue.length;
  if (len <= 6) {
    return `*** (${len} chars)`;
  }
  if (kind === 'SECRET' && rawValue.startsWith('-----BEGIN')) {
    return `PEM*** (${len} chars)`;
  }
  let prefixLen = len <= 10 ? 2 : Math.min(4, Math.floor(len / 4));
  if (kind === 'EMAIL') {
    const atIdx = rawValue.indexOf('@');
    if (atIdx > 0 && atIdx < prefixLen) {
      prefixLen = atIdx;
    }
  }
  const safePrefix = rawValue
    .slice(0, prefixLen)
    .replace(/[\r\n\t\u0000-\u001f]/gu, ' ')
    .trimEnd();
  if (!safePrefix) {
    return `*** (${len} chars)`;
  }
  return `${safePrefix}*** (${len} chars)`;
}

/**
 * 校验并归一化隐私脱敏配置：
 * - 解析可选 `actions` 分级策略，始终在返回值上填充规范化的 `actions`；
 * - 若提供了 `actions`，同步归一化旧版布尔字段（`actions.<k> !== 'off'`）；
 * - 清理、去重并裁剪 `customTerms` / `neverMask` 至最多 200 项。
 */
export function parsePrivacyMaskingConfig(raw: unknown): PrivacyMaskingConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ...DEFAULT_PRIVACY_MASKING_CONFIG,
      actions: { ...DEFAULT_PRIVACY_CATEGORY_ACTIONS },
      customTerms: [],
      neverMask: [],
    };
  }
  const obj = raw as Record<string, unknown>;
  const rawMaskSecrets =
    typeof obj.maskSecrets === 'boolean' ? obj.maskSecrets : DEFAULT_PRIVACY_MASKING_CONFIG.maskSecrets;
  const rawMaskEmails =
    typeof obj.maskEmails === 'boolean' ? obj.maskEmails : DEFAULT_PRIVACY_MASKING_CONFIG.maskEmails;
  const rawMaskIps =
    typeof obj.maskIps === 'boolean' ? obj.maskIps : DEFAULT_PRIVACY_MASKING_CONFIG.maskIps;

  const hasActionsObj =
    Boolean(obj.actions) && typeof obj.actions === 'object' && !Array.isArray(obj.actions);
  const actions = resolvePrivacyCategoryActions({
    enabled: false,
    maskSecrets: rawMaskSecrets,
    maskEmails: rawMaskEmails,
    maskIps: rawMaskIps,
    ...(hasActionsObj ? { actions: obj.actions as PrivacyCategoryActions } : {}),
    customTerms: [],
    neverMask: [],
  });

  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_PRIVACY_MASKING_CONFIG.enabled,
    maskSecrets: hasActionsObj ? actions.secrets !== 'off' : rawMaskSecrets,
    maskEmails: hasActionsObj ? actions.emails !== 'off' : rawMaskEmails,
    maskIps: hasActionsObj ? actions.ips !== 'off' : rawMaskIps,
    actions,
    customTerms: cleanTermList(obj.customTerms),
    neverMask: cleanTermList(obj.neverMask),
  };
}

/** 生成 32 字节（64 位十六进制）随机 HMAC 密钥，用于跨回合与跨重启稳定的确定性占位符。 */
export function generatePrivacyHmacKey(): string {
  return randomBytes(32).toString('hex');
}

/**
 * 端侧可逆隐私脱敏引擎。
 * 维护有界 LRU 双向映射表（默认最多 4096 条），支持文本与 JSON 载荷的脱敏和还原。
 */
export class PrivacyMaskingEngine {
  private readonly config: PrivacyMaskingConfig;
  private readonly actions: PrivacyCategoryActions;
  private readonly hmacKey: string;
  private readonly maxEntries: number;
  private readonly neverMaskLower: ReadonlySet<string>;
  private readonly customTermsRe: RegExp | undefined;
  private readonly customRegexes: readonly RegExp[] = [];

  /** placeholder -> original（按访问/写入顺序维护 LRU，末尾为最新）。 */
  private readonly placeholderToOriginal = new Map<string, string>();
  /** `${kind}:${original}` -> placeholder（与 placeholderToOriginal 同步淘汰）。 */
  private readonly cacheKeyToPlaceholder = new Map<string, string>();
  /** placeholder -> `${kind}:${original}`（用于淘汰时同步清理反向缓存）。 */
  private readonly placeholderToCacheKey = new Map<string, string>();

  constructor(options: PrivacyMaskingEngineOptions) {
    this.config = parsePrivacyMaskingConfig(options.config);
    this.actions = resolvePrivacyCategoryActions(this.config);
    this.hmacKey = options.hmacKey;
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_MAPPING_ENTRIES);
    this.neverMaskLower = new Set(this.config.neverMask.map((term) => term.toLowerCase()));

    if (this.config.customTerms.length > 0) {
      const literals: string[] = [];
      const compiledRegexes: RegExp[] = [];
      for (const term of this.config.customTerms) {
        const regexMatch = /^\/(.+)\/([gimsuy]*)$/u.exec(term);
        if (regexMatch && regexMatch[1] && regexMatch[1].length <= 200) {
          try {
            const rawFlags = regexMatch[2] ?? '';
            const safeFlags = Array.from(new Set(['g', 'u', ...rawFlags.replace(/[^imsu]/g, '').split('')])).join('');
            compiledRegexes.push(new RegExp(regexMatch[1], safeFlags));
            continue;
          } catch {
            // 无效正则回退为字面量匹配，不阻断引擎初始化
          }
        }
        literals.push(term);
      }
      if (literals.length > 0) {
        const sorted = [...literals].sort((a, b) => b.length - a.length);
        this.customTermsRe = new RegExp(sorted.map(escapeRegExp).join('|'), 'gu');
      }
      this.customRegexes = compiledRegexes;
    }
  }

  getConfig(): PrivacyMaskingConfig {
    return this.config;
  }

  getActions(): PrivacyCategoryActions {
    return { ...this.actions };
  }

  getMappingCount(): number {
    return this.placeholderToOriginal.size;
  }

  getMappings(): ReadonlyMap<string, string> {
    return new Map(this.placeholderToOriginal);
  }

  clear(): void {
    this.placeholderToOriginal.clear();
    this.cacheKeyToPlaceholder.clear();
    this.placeholderToCacheKey.clear();
  }

  /** 计算指定类别与原文的确定性占位符（不会修改映射表）。 */
  computePlaceholder(kind: PrivacyMaskKind, value: string): string {
    const digest = createHmac('sha256', this.hmacKey)
      .update(`${kind}:${value}`, 'utf8')
      .digest('hex')
      .slice(0, 10);
    return `{{${kind}_${digest}}}`;
  }

  private isNeverMasked(candidate: string): boolean {
    if (!candidate) return true;
    if (PLACEHOLDER_EXACT_RE.test(candidate)) return true;
    return this.neverMaskLower.has(candidate.toLowerCase());
  }

  private touchAndRegister(
    kind: PrivacyMaskKind,
    value: string,
    requestMappings?: Map<string, string>,
  ): string {
    const cacheKey = `${kind}:${value}`;
    let placeholder = this.cacheKeyToPlaceholder.get(cacheKey);
    if (!placeholder) {
      placeholder = this.computePlaceholder(kind, value);
    }

    if (this.placeholderToOriginal.has(placeholder)) {
      this.placeholderToOriginal.delete(placeholder);
    } else if (this.placeholderToOriginal.size >= this.maxEntries) {
      const oldestPlaceholder = this.placeholderToOriginal.keys().next().value;
      if (oldestPlaceholder !== undefined) {
        this.placeholderToOriginal.delete(oldestPlaceholder);
        const oldestKey = this.placeholderToCacheKey.get(oldestPlaceholder);
        if (oldestKey !== undefined) {
          this.cacheKeyToPlaceholder.delete(oldestKey);
          this.placeholderToCacheKey.delete(oldestPlaceholder);
        }
      }
    }

    this.placeholderToOriginal.set(placeholder, value);
    this.cacheKeyToPlaceholder.set(cacheKey, placeholder);
    this.placeholderToCacheKey.set(placeholder, cacheKey);
    requestMappings?.set(placeholder, value);
    return placeholder;
  }

  private findExistingPlaceholders(text: string): string[] {
    if (!text.includes('{{')) return [];
    const found: string[] = [];
    PLACEHOLDER_GLOBAL_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PLACEHOLDER_GLOBAL_RE.exec(text)) !== null) {
      const placeholder = match[0];
      if (this.placeholderToOriginal.has(placeholder)) {
        found.push(placeholder);
      }
    }
    return found;
  }

  private commitExistingPlaceholders(placeholders: readonly string[], requestMappings?: Map<string, string>): void {
    if (!requestMappings || placeholders.length === 0) return;
    for (const placeholder of placeholders) {
      const existing = this.placeholderToOriginal.get(placeholder);
      if (existing !== undefined) {
        // 刷新 LRU 热度并带入本次请求的还原表
        this.placeholderToOriginal.delete(placeholder);
        this.placeholderToOriginal.set(placeholder, existing);
        requestMappings.set(placeholder, existing);
      }
    }
  }

  private applyToUnmaskedSegments(text: string, transform: (segment: string) => string): string {
    if (!text.includes('{{')) {
      return transform(text);
    }
    const parts = text.split(PLACEHOLDER_SPLIT_RE);
    let changed = false;
    for (let i = 0; i < parts.length; i += 2) {
      const segment = parts[i];
      if (!segment) continue;
      const next = transform(segment);
      if (next !== segment) {
        parts[i] = next;
        changed = true;
      }
    }
    return changed ? parts.join('') : text;
  }

  private scanText(
    text: string,
    opts: {
      readonly mutateSession: boolean;
      readonly requestMappings?: Map<string, string>;
      readonly stagedMasks?: Array<{ readonly kind: PrivacyMaskKind; readonly value: string }>;
      readonly ignoreGlobalEnabled?: boolean;
    },
  ): {
    readonly text: string;
    readonly maskedCount: number;
    readonly warnedCount: number;
    readonly blocked: boolean;
    readonly blockedCategories: readonly PrivacyCategoryKey[];
    readonly categories: readonly PrivacyCategoryKey[];
    readonly matches: readonly PrivacyPreviewMatch[];
    readonly existingPlaceholders: readonly string[];
  } {
    if ((!opts.ignoreGlobalEnabled && !this.config.enabled) || !text) {
      return {
        text,
        maskedCount: 0,
        warnedCount: 0,
        blocked: false,
        blockedCategories: [],
        categories: [],
        matches: [],
        existingPlaceholders: [],
      };
    }

    const existingPlaceholders = this.findExistingPlaceholders(text);
    if (opts.mutateSession) {
      this.commitExistingPlaceholders(existingPlaceholders, opts.requestMappings);
    }

    let current = text;
    let maskedCount = 0;
    let warnedCount = 0;
    let blocked = false;
    const blockedCatSet = new Set<PrivacyCategoryKey>();
    const catSet = new Set<PrivacyCategoryKey>();
    const matches: PrivacyPreviewMatch[] = [];

    const recordMatch = (kind: PrivacyMaskKind, action: PrivacyMaskAction, value: string): string => {
      const category = kindToCategory(kind);
      catSet.add(category);
      const hint = formatPrivacySafeHint(kind, value);
      if (action === 'mask') {
        maskedCount += 1;
        const placeholder = opts.mutateSession
          ? this.touchAndRegister(kind, value, opts.requestMappings)
          : this.computePlaceholder(kind, value);
        opts.stagedMasks?.push({ kind, value });
        matches.push({ category, action, placeholder, hint });
        return placeholder;
      }
      if (action === 'warn') {
        warnedCount += 1;
        matches.push({ category, action, hint });
        return value;
      }
      if (action === 'block') {
        blocked = true;
        blockedCatSet.add(category);
        matches.push({ category, action, hint });
        return value;
      }
      return value;
    };

    const runSimpleCategory = (
      regex: RegExp,
      kind: PrivacyMaskKind,
      action: PrivacyMaskAction,
      extraSkip?: (val: string) => boolean,
    ): void => {
      if (action === 'off') return;
      current = this.applyToUnmaskedSegments(current, (segment) => {
        regex.lastIndex = 0;
        if (action === 'mask') {
          return segment.replace(regex, (match) => {
            if (this.isNeverMasked(match) || extraSkip?.(match)) {
              return match;
            }
            return recordMatch(kind, action, match);
          });
        }
        let m: RegExpExecArray | null;
        while ((m = regex.exec(segment)) !== null) {
          const val = m[0];
          if (this.isNeverMasked(val) || extraSkip?.(val)) continue;
          recordMatch(kind, action, val);
        }
        return segment;
      });
    };

    const secretsAction = this.actions.secrets;
    if (secretsAction === 'mask') {
      // 1. 多行 PEM 私钥块优先，避免内部 base64 片段被其它规则误切
      if (current.includes('PRIVATE KEY-----')) {
        runSimpleCategory(PEM_PRIVATE_KEY_RE, 'SECRET', secretsAction);
      }
      // 2. 高精度结构化凭据（JWT、sk-、GitHub、AWS、Google、Slack）
      runSimpleCategory(JWT_RE, 'SECRET', secretsAction);
      runSimpleCategory(SK_KEY_RE, 'SECRET', secretsAction);
      runSimpleCategory(GITHUB_TOKEN_RE, 'SECRET', secretsAction);
      runSimpleCategory(AWS_ACCESS_KEY_RE, 'SECRET', secretsAction);
      runSimpleCategory(GOOGLE_API_KEY_RE, 'SECRET', secretsAction);
      runSimpleCategory(SLACK_TOKEN_RE, 'SECRET', secretsAction);

      // 3. Bearer <token>（保留 Bearer 前缀，仅脱敏令牌本体）
      current = this.applyToUnmaskedSegments(current, (segment) => {
        BEARER_TOKEN_RE.lastIndex = 0;
        return segment.replace(BEARER_TOKEN_RE, (full, prefix: string, token: string) => {
          if (this.isNeverMasked(token)) return full;
          return `${prefix}${recordMatch('SECRET', secretsAction, token)}`;
        });
      });

      // 3.5 数据库连接串凭据（保留 scheme/user/host，仅脱敏密码段）
      current = this.applyToUnmaskedSegments(current, (segment) => {
        DB_CONN_SECRET_RE.lastIndex = 0;
        return segment.replace(DB_CONN_SECRET_RE, (full, prefix: string, secret: string, at: string) => {
          if (this.isNeverMasked(secret)) return full;
          return `${prefix}${recordMatch('SECRET', secretsAction, secret)}${at}`;
        });
      });

      // 4. 键值赋值（password=... / api_key=... / secret=...，保留键名与引号）
      current = this.applyToUnmaskedSegments(current, (segment) => {
        KV_SECRET_RE.lastIndex = 0;
        return segment.replace(
          KV_SECRET_RE,
          (
            full,
            keyPrefix: string,
            _keyQuote: string,
            valQuote: string | undefined,
            quotedVal: string | undefined,
            unquotedVal: string | undefined,
          ) => {
            if (quotedVal !== undefined && valQuote !== undefined) {
              if (quotedVal.startsWith('$') || quotedVal.startsWith('{{') || this.isNeverMasked(quotedVal)) {
                return full;
              }
              return `${keyPrefix}${valQuote}${recordMatch('SECRET', secretsAction, quotedVal)}${valQuote}`;
            }
            if (unquotedVal !== undefined) {
              if (
                unquotedVal.startsWith('$') ||
                unquotedVal.startsWith('{{') ||
                SAFE_UNQUOTED_KV_VALUES.has(unquotedVal.toLowerCase()) ||
                ENV_REF_VALUE_RE.test(unquotedVal) ||
                this.isNeverMasked(unquotedVal)
              ) {
                return full;
              }
              return `${keyPrefix}${recordMatch('SECRET', secretsAction, unquotedVal)}`;
            }
            return full;
          },
        );
      });
    } else if (secretsAction === 'warn' || secretsAction === 'block') {
      // 非替换模式下记录已命中区间，避免 `Bearer sk-...` 或 `api_key="sk-..."` 被多条密钥规则重复计数
      this.applyToUnmaskedSegments(current, (segment) => {
        const claimed: Array<[number, number]> = [];
        const scanRegex = (regex: RegExp): void => {
          regex.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = regex.exec(segment)) !== null) {
            const val = m[0];
            const start = m.index;
            const end = start + val.length;
            if (this.isNeverMasked(val) || overlapsClaimed(start, end, claimed)) continue;
            claimed.push([start, end]);
            recordMatch('SECRET', secretsAction, val);
          }
        };

        if (segment.includes('PRIVATE KEY-----')) {
          scanRegex(PEM_PRIVATE_KEY_RE);
        }
        scanRegex(JWT_RE);
        scanRegex(SK_KEY_RE);
        scanRegex(GITHUB_TOKEN_RE);
        scanRegex(AWS_ACCESS_KEY_RE);
        scanRegex(GOOGLE_API_KEY_RE);
        scanRegex(SLACK_TOKEN_RE);

        BEARER_TOKEN_RE.lastIndex = 0;
        let bearerMatch: RegExpExecArray | null;
        while ((bearerMatch = BEARER_TOKEN_RE.exec(segment)) !== null) {
          const prefix = bearerMatch[1] ?? '';
          const token = bearerMatch[2] ?? '';
          const start = bearerMatch.index + prefix.length;
          const end = start + token.length;
          if (!token || this.isNeverMasked(token) || overlapsClaimed(start, end, claimed)) continue;
          claimed.push([start, end]);
          recordMatch('SECRET', secretsAction, token);
        }

        DB_CONN_SECRET_RE.lastIndex = 0;
        let dbMatch: RegExpExecArray | null;
        while ((dbMatch = DB_CONN_SECRET_RE.exec(segment)) !== null) {
          const prefix = dbMatch[1] ?? '';
          const secret = dbMatch[2] ?? '';
          const start = dbMatch.index + prefix.length;
          const end = start + secret.length;
          if (!secret || this.isNeverMasked(secret) || overlapsClaimed(start, end, claimed)) continue;
          claimed.push([start, end]);
          recordMatch('SECRET', secretsAction, secret);
        }

        KV_SECRET_RE.lastIndex = 0;
        let kvMatch: RegExpExecArray | null;
        while ((kvMatch = KV_SECRET_RE.exec(segment)) !== null) {
          const keyPrefix = kvMatch[1] ?? '';
          const valQuote = kvMatch[3];
          const quotedVal = kvMatch[4];
          const unquotedVal = kvMatch[5];
          if (quotedVal !== undefined && valQuote !== undefined) {
            if (quotedVal.startsWith('$') || quotedVal.startsWith('{{') || this.isNeverMasked(quotedVal)) {
              continue;
            }
            const start = kvMatch.index + keyPrefix.length + valQuote.length;
            const end = start + quotedVal.length;
            if (overlapsClaimed(start, end, claimed)) continue;
            claimed.push([start, end]);
            recordMatch('SECRET', secretsAction, quotedVal);
          } else if (unquotedVal !== undefined) {
            if (
              unquotedVal.startsWith('$') ||
              unquotedVal.startsWith('{{') ||
              SAFE_UNQUOTED_KV_VALUES.has(unquotedVal.toLowerCase()) ||
              ENV_REF_VALUE_RE.test(unquotedVal) ||
              this.isNeverMasked(unquotedVal)
            ) {
              continue;
            }
            const start = kvMatch.index + keyPrefix.length;
            const end = start + unquotedVal.length;
            if (overlapsClaimed(start, end, claimed)) continue;
            claimed.push([start, end]);
            recordMatch('SECRET', secretsAction, unquotedVal);
          }
        }
        return segment;
      });
    }

    if (this.actions.emails !== 'off' && current.includes('@')) {
      runSimpleCategory(EMAIL_RE, 'EMAIL', this.actions.emails);
    }

    if (this.actions.ips !== 'off') {
      runSimpleCategory(IPV4_RE, 'IP', this.actions.ips, (ip) => EXCLUDED_IPS.has(ip));
    }

    if (this.actions.custom !== 'off') {
      if (this.customTermsRe) {
        runSimpleCategory(this.customTermsRe, 'TERM', this.actions.custom);
      }
      for (const re of this.customRegexes) {
        runSimpleCategory(re, 'TERM', this.actions.custom);
      }
    }

    return {
      text: current,
      maskedCount,
      warnedCount,
      blocked,
      blockedCategories: Array.from(blockedCatSet),
      categories: Array.from(catSet),
      matches,
      existingPlaceholders,
    };
  }

  /** 对纯文本执行可逆脱敏。 */
  maskText(text: string): MaskTextResult {
    const res = this.scanText(text, { mutateSession: true });
    return { text: res.text, maskedCount: res.maskedCount };
  }

  /**
   * 实时沙盒预览：按各分类动作分级演算，返回脱敏后文本、命中明细与阻断状态，
   * 绝不修改引擎内部会话映射表（`getMappingCount()` 不变）。
   */
  previewText(text: string, options?: PreviewTextOptions): PrivacyPreviewResult {
    const ignoreGlobalEnabled = options?.ignoreGlobalEnabled ?? true;
    const res = this.scanText(text, { mutateSession: false, ignoreGlobalEnabled });
    return {
      outputText: res.text,
      maskedCount: res.maskedCount,
      warnedCount: res.warnedCount,
      blocked: res.blocked,
      blockedCategories: res.blockedCategories,
      matches: res.matches,
    };
  }

  /**
   * 安全遍历 JSON 请求体并按类别动作分级执行（`mask` / `warn` / `block` / `off`）：
   * - 绝不修改 `model` / `role` / `type` / `id` / `tool_use_id` / `call_id` / `name` / `media_type` / `mime_type` / `stop_reason` 等结构化字段；
   * - 命中 `block` 类别时仍继续扫描其余类别以汇总全部阻断原因，且保持原始 `rawBody` 零修改、不污染会话映射表。
   */
  evaluateJsonPayload(rawBody: Buffer): EvaluateJsonPayloadResult {
    if (!this.config.enabled || rawBody.length === 0) {
      return {
        body: rawBody,
        maskedCount: 0,
        warnedCount: 0,
        blocked: false,
        blockedCount: 0,
        blockedCategories: [],
        blockedHints: [],
        categories: [],
        previewHints: [],
        mappings: new Map(),
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return {
        body: rawBody,
        maskedCount: 0,
        warnedCount: 0,
        blocked: false,
        blockedCount: 0,
        blockedCategories: [],
        blockedHints: [],
        categories: [],
        previewHints: [],
        mappings: new Map(),
      };
    }

    const stagedMasks: Array<{ readonly kind: PrivacyMaskKind; readonly value: string }> = [];
    const existingPlaceholders: string[] = [];
    const blockedCatSet = new Set<PrivacyCategoryKey>();
    const catSet = new Set<PrivacyCategoryKey>();
    const previewHintSet = new Set<string>();
    const previewHints: string[] = [];
    const blockedHintSet = new Set<string>();
    const blockedHints: string[] = [];
    let totalMasked = 0;
    let totalWarned = 0;
    let totalBlocked = 0;
    let blocked = false;

    const walk = (node: unknown, isRoot: boolean): unknown => {
      if (typeof node === 'string') {
        const res = this.scanText(node, {
          mutateSession: false,
          stagedMasks,
        });
        totalMasked += res.maskedCount;
        totalWarned += res.warnedCount;
        if (res.blocked) blocked = true;
        for (const cat of res.blockedCategories) blockedCatSet.add(cat);
        for (const cat of res.categories) catSet.add(cat);
        for (const ph of res.existingPlaceholders) existingPlaceholders.push(ph);
        for (const match of res.matches) {
          if (match.action === 'block') {
            totalBlocked += 1;
            if (blockedHints.length < MAX_PREVIEW_HINTS && !blockedHintSet.has(match.hint)) {
              blockedHintSet.add(match.hint);
              blockedHints.push(match.hint);
            }
          }
          if (previewHints.length < MAX_PREVIEW_HINTS && !previewHintSet.has(match.hint)) {
            previewHintSet.add(match.hint);
            previewHints.push(match.hint);
          }
        }
        return res.text;
      }
      if (Array.isArray(node)) {
        let arrChanged = false;
        const nextArr = node.map((item) => {
          const updated = walk(item, false);
          if (updated !== item) arrChanged = true;
          return updated;
        });
        return arrChanged ? nextArr : node;
      }
      if (node && typeof node === 'object') {
        const obj = node as Record<string, unknown>;
        const isBinaryMedia = isBinaryMediaContainer(obj);
        let objChanged = false;
        const nextObj: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(obj)) {
          if (
            PROTECTED_JSON_KEYS.has(key) ||
            (isRoot && PROTECTED_ROOT_KEYS.has(key)) ||
            (key === 'data' && isBinaryMedia)
          ) {
            nextObj[key] = value;
            continue;
          }
          const updated = walk(value, false);
          if (updated !== value) objChanged = true;
          nextObj[key] = updated;
        }
        return objChanged ? nextObj : node;
      }
      return node;
    };

    const masked = walk(parsed, true);
    if (blocked) {
      return {
        body: rawBody,
        maskedCount: 0,
        warnedCount: totalWarned,
        blocked: true,
        blockedCount: totalBlocked,
        blockedCategories: Array.from(blockedCatSet),
        blockedHints,
        categories: Array.from(catSet),
        previewHints,
        mappings: new Map(),
      };
    }

    const requestMappings = new Map<string, string>();
    this.commitExistingPlaceholders(existingPlaceholders, requestMappings);
    for (const entry of stagedMasks) {
      this.touchAndRegister(entry.kind, entry.value, requestMappings);
    }

    return {
      body: totalMasked === 0 ? rawBody : Buffer.from(JSON.stringify(masked), 'utf8'),
      maskedCount: totalMasked,
      warnedCount: totalWarned,
      blocked: false,
      blockedCount: 0,
      blockedCategories: [],
      blockedHints: [],
      categories: Array.from(catSet),
      previewHints,
      mappings: requestMappings,
    };
  }

  /**
   * 安全遍历 JSON 请求体，仅脱敏对话/指令/工具输出等文本内容，
   * 绝不修改 `model` / `role` / `type` / `id` / `tool_use_id` / `call_id` / `name` / `media_type` / `mime_type` / `stop_reason` 等结构化字段。
   */
  maskJsonPayload(rawBody: Buffer): MaskJsonPayloadResult {
    const evaluated = this.evaluateJsonPayload(rawBody);
    return {
      body: evaluated.body,
      maskedCount: evaluated.maskedCount,
      mappings: evaluated.mappings,
    };
  }

  private lookupOriginal(
    placeholder: string,
    extraMappings?: ReadonlyMap<string, string>,
  ): string | undefined {
    const fromExtra = extraMappings?.get(placeholder);
    if (fromExtra !== undefined) return fromExtra;
    const fromSession = this.placeholderToOriginal.get(placeholder);
    if (fromSession !== undefined) {
      this.placeholderToOriginal.delete(placeholder);
      this.placeholderToOriginal.set(placeholder, fromSession);
      return fromSession;
    }
    return undefined;
  }

  /** 将文本中的占位符还原为原始值（优先查 `extraMappings`，再查会话表）。 */
  restoreText(text: string, extraMappings?: ReadonlyMap<string, string>): string {
    if (!text || !text.includes('{{')) return text;
    if (this.placeholderToOriginal.size === 0 && (!extraMappings || extraMappings.size === 0)) {
      return text;
    }
    PLACEHOLDER_GLOBAL_RE.lastIndex = 0;
    return text.replace(PLACEHOLDER_GLOBAL_RE, (match) => this.lookupOriginal(match, extraMappings) ?? match);
  }

  /** 解析并还原 JSON 响应体中的全部占位符（自动处理多行/引号等 JSON 字符串转义）。 */
  restoreJsonPayload(rawBody: Buffer, extraMappings?: ReadonlyMap<string, string>): Buffer {
    if (rawBody.length === 0) return rawBody;
    if (this.placeholderToOriginal.size === 0 && (!extraMappings || extraMappings.size === 0)) {
      return rawBody;
    }
    const rawStr = rawBody.toString('utf8');
    if (!rawStr.includes('{{')) return rawBody;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawStr);
    } catch {
      return rawBody;
    }

    let changed = false;
    const walk = (node: unknown): unknown => {
      if (typeof node === 'string') {
        const restored = this.restoreText(node, extraMappings);
        if (restored !== node) changed = true;
        return restored;
      }
      if (Array.isArray(node)) {
        let arrChanged = false;
        const nextArr = node.map((item) => {
          const updated = walk(item);
          if (updated !== item) arrChanged = true;
          return updated;
        });
        return arrChanged ? nextArr : node;
      }
      if (node && typeof node === 'object') {
        const obj = node as Record<string, unknown>;
        let objChanged = false;
        const nextObj: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(obj)) {
          const updated = walk(value);
          if (updated !== value) objChanged = true;
          nextObj[key] = updated;
        }
        return objChanged ? nextObj : node;
      }
      return node;
    };

    const restored = walk(parsed);
    if (!changed) return rawBody;
    return Buffer.from(JSON.stringify(restored), 'utf8');
  }
}

export { PrivacyMaskingEngine as PrivacyMaskingSession };

export type PrivacyAuditRecordInput = Omit<PrivacyAuditEntry, 'id' | 'timestamp'> & {
  readonly timestamp?: number;
};

/**
 * 纯内存环形隐私审计缓冲（默认保留最近 50 条）：
 * - 绝不写入磁盘或持久化设置；
 * - 仅保存脱敏动作、命中类别、计数与经 `formatPrivacySafeHint` 脱敏后的安全提示，绝不存储原始明文。
 */
export class PrivacyAuditBuffer {
  private readonly maxEntries: number;
  private readonly onChange?: () => void;
  private readonly entries: PrivacyAuditEntry[] = [];

  constructor(maxEntries = DEFAULT_MAX_AUDIT_ENTRIES, onChange?: () => void) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
    this.onChange = onChange;
  }

  record(entry: PrivacyAuditRecordInput): PrivacyAuditEntry {
    const timestamp =
      typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)
        ? Math.round(entry.timestamp)
        : Date.now();
    const categories = Array.from(new Set(entry.categories));
    const previewHints = entry.previewHints
      ?.map((hint) => hint.trim())
      .filter(Boolean)
      .slice(0, MAX_PREVIEW_HINTS);
    const full: PrivacyAuditEntry = {
      id: randomUUID(),
      timestamp,
      action: entry.action,
      categories,
      matchCount: Math.max(0, Math.floor(entry.matchCount)),
      ...(previewHints && previewHints.length > 0 ? { previewHints } : {}),
      ...(entry.providerId ? { providerId: entry.providerId } : {}),
      ...(entry.providerName ? { providerName: entry.providerName } : {}),
      ...(entry.backendId ? { backendId: entry.backendId } : {}),
      ...(entry.model ? { model: entry.model } : {}),
    };
    this.entries.unshift(full);
    if (this.entries.length > this.maxEntries) {
      this.entries.length = this.maxEntries;
    }
    this.onChange?.();
    return full;
  }

  list(): readonly PrivacyAuditEntry[] {
    return [...this.entries];
  }

  clear(): void {
    if (this.entries.length === 0) return;
    this.entries.length = 0;
    this.onChange?.();
  }
}

/**
 * 跨 chunk 边界安全的流式占位符还原器。
 * 仅缓冲尾部匹配 `{{...` 的最小不完整前缀（最多 23 字符），完整占位符与普通文本立即释放。
 */
export class StreamingMaskRestorer {
  private readonly mappings: ReadonlyMap<string, string>;
  private readonly jsonStringSafe: boolean;
  private pending = '';

  constructor(mappings: ReadonlyMap<string, string>, options?: StreamingMaskRestorerOptions) {
    this.mappings = mappings;
    this.jsonStringSafe = options?.jsonStringSafe === true;
  }

  private replaceComplete(text: string): string {
    if (!text.includes('{{')) return text;
    PLACEHOLDER_GLOBAL_RE.lastIndex = 0;
    return text.replace(PLACEHOLDER_GLOBAL_RE, (match) => {
      const original = this.mappings.get(match);
      if (original === undefined) return match;
      return this.jsonStringSafe ? escapeJsonStringContent(original) : original;
    });
  }

  /**
   * 在 `combined` 末尾查找最早的严格占位符前缀起始位置（仅扫描最后 `MAX_PLACEHOLDER_BUFFER_LEN - 1` 字符）。
   * 拆分发生在替换之前，因此还原后原文尾部即使包含 `{{` 也不会被误判并重新缓冲。
   */
  private findTrailingPrefixStart(combined: string): number {
    const startFloor = Math.max(0, combined.length - (MAX_PLACEHOLDER_BUFFER_LEN - 1));
    for (let i = startFloor; i < combined.length; i += 1) {
      if (combined.charCodeAt(i) !== 123) continue; // '{'
      if (isPlaceholderStrictPrefix(combined.slice(i))) {
        return i;
      }
    }
    return combined.length;
  }

  push(chunk: string): string {
    if (!chunk) return '';
    if (this.mappings.size === 0) return chunk;

    const combined = this.pending + chunk;
    const splitAt = this.findTrailingPrefixStart(combined);
    const safePart = combined.slice(0, splitAt);
    this.pending = combined.slice(splitAt);
    return safePart ? this.replaceComplete(safePart) : '';
  }

  flush(): string {
    if (!this.pending) return '';
    const tail = this.pending;
    this.pending = '';
    return this.mappings.size === 0 ? tail : this.replaceComplete(tail);
  }
}
