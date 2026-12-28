/**
 * Prompt Apps 参数化表单纯工具函数（P2-8）：
 * - `extractPromptPlaceholders`：按首次出现顺序提取去重占位符名称（如 `{{target}}`）
 * - `renderPromptAppTemplate`：单遍正则替换，防止替换值自身包含 `{{x}}` 时触发二次展开
 * - `buildDefaultFieldValues`：生成表单初始默认值映射
 * - `validatePromptAppValues`：校验必填项、数值范围、下拉选项与日期格式
 */

import type { ChatCommandField } from './viewModel/chat.ts';

export type PromptAppFieldValue = string | number | boolean | readonly string[] | undefined;
export type PromptAppValues = Readonly<Record<string, PromptAppFieldValue>>;

export interface PromptAppValidationResult {
  readonly valid: boolean;
  readonly errors: Readonly<Record<string, string>>;
}

const PROMPT_PLACEHOLDER_RE = /\{\{\s*([^{}\s]+)\s*\}\}/gu;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function formatPlaceholderValue(value: Exclude<PromptAppFieldValue, undefined>): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (Array.isArray(value)) return value.map((item) => String(item)).join(', ');
  return String(value);
}

function isValidIsoDate(raw: string): boolean {
  const match = ISO_DATE_RE.exec(raw);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * 从模板字符串中提取所有 `{{key}}` 占位符名称，按首次出现顺序去重。
 */
export function extractPromptPlaceholders(template: string): string[] {
  if (!template) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  PROMPT_PLACEHOLDER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PROMPT_PLACEHOLDER_RE.exec(template)) !== null) {
    const key = match[1];
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  return result;
}

/**
 * 单遍正则替换模板中的 `{{key}}` 占位符：
 * - 替换值本身若包含 `{{other}}` 或 `{{key}}` 不会被再次展开（防二次展开注入）
 * - 使用 `hasOwn` 防御原型链属性误匹配（如 `{{toString}}`）
 * - 未提供的 key（缺失或值为 `undefined`）保留原占位符文本
 */
export function renderPromptAppTemplate(template: string, values: PromptAppValues): string {
  if (!template) return '';
  return template.replace(PROMPT_PLACEHOLDER_RE, (fullMatch, rawKey: string) => {
    if (!hasOwn(values, rawKey)) return fullMatch;
    const value = values[rawKey];
    if (value === undefined) return fullMatch;
    return formatPlaceholderValue(value);
  });
}

/**
 * 根据字段定义构造默认表单值映射。
 */
export function buildDefaultFieldValues(fields: readonly ChatCommandField[]): Record<string, string> {
  const defaults: Record<string, string> = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      defaults[field.key] = String(field.defaultValue);
    } else if (field.type === 'checkbox') {
      defaults[field.key] = 'false';
    } else {
      defaults[field.key] = '';
    }
  }
  return defaults;
}

/**
 * 校验 Prompt App 表单输入值。
 */
export function validatePromptAppValues(
  fields: readonly ChatCommandField[],
  values: PromptAppValues,
): PromptAppValidationResult {
  const errors: Record<string, string> = {};

  for (const field of fields) {
    const label = field.label || field.key;
    const rawValue = hasOwn(values, field.key) ? values[field.key] : undefined;

    if (field.type === 'checkbox') {
      const checked = rawValue === true || rawValue === 'true';
      const validBool =
        rawValue === undefined ||
        rawValue === '' ||
        rawValue === true ||
        rawValue === false ||
        rawValue === 'true' ||
        rawValue === 'false';
      if (!validBool) {
        errors[field.key] = `${label} must be true or false`;
        continue;
      }
      if (field.required && !checked) {
        errors[field.key] = `${label} is required`;
      }
      continue;
    }

    if (Array.isArray(rawValue)) {
      const items = rawValue.map((item) => String(item).trim()).filter(Boolean);
      if (field.required && items.length === 0) {
        errors[field.key] = `${label} is required`;
      }
      continue;
    }

    const text =
      rawValue === undefined
        ? ''
        : typeof rawValue === 'number'
          ? Number.isFinite(rawValue)
            ? String(rawValue)
            : 'NaN'
          : String(rawValue);
    const trimmed = text.trim();

    if (!trimmed) {
      if (field.required) {
        errors[field.key] = `${label} is required`;
      }
      continue;
    }

    if (field.type === 'number') {
      const num = typeof rawValue === 'number' ? rawValue : Number(trimmed);
      if (!Number.isFinite(num)) {
        errors[field.key] = `${label} must be a valid number`;
        continue;
      }
      if (field.min !== undefined && num < field.min) {
        errors[field.key] = `${label} must be at least ${field.min}`;
        continue;
      }
      if (field.max !== undefined && num > field.max) {
        errors[field.key] = `${label} must be at most ${field.max}`;
        continue;
      }
      continue;
    }

    if (field.type === 'select' && field.options && field.options.length > 0) {
      const allowed = new Set(field.options.map((opt) => opt.value));
      if (!allowed.has(trimmed) && !allowed.has(text)) {
        errors[field.key] = `${label} must be one of the allowed options`;
        continue;
      }
      continue;
    }

    if (field.type === 'date') {
      if (!isValidIsoDate(trimmed)) {
        errors[field.key] = `${label} must be a valid date (YYYY-MM-DD)`;
      }
    }
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
  };
}
