/**
 * 界面文字。语言由 Host 决定（VS Code 的显示语言或设置 `harnessDeck.ui.language`），随快照下发。
 * 文案按领域拆分在 `./i18n/` 下；新增文字时两种语言都要写：`en` 的类型来自 `zh`，漏写会在类型检查时报错。
 */
import type { Locale } from '@harness-deck/shared';
import { useView } from './store.ts';
import * as browser from './i18n/browser.ts';
import * as chat from './i18n/chat.ts';
import * as circle from './i18n/circle.ts';
import * as core from './i18n/core.ts';
import * as gatewayGovernance from './i18n/gatewayGovernance.ts';
import * as remote from './i18n/remote.ts';
import * as settings from './i18n/settings.ts';
import * as settingsIntegrations from './i18n/settingsIntegrations.ts';
import * as workbench from './i18n/workbench.ts';
import * as workbenchDevtools from './i18n/workbenchDevtools.ts';

const zh = {
  ...core.zh,
  ...chat.zh,
  ...settings.zh,
  ...settingsIntegrations.zh,
  ...workbench.zh,
  ...workbenchDevtools.zh,
  ...browser.zh,
  ...remote.zh,
  ...circle.zh,
  ...gatewayGovernance.zh,
} as const;

export type MessageKey = keyof typeof zh;

const en: Record<MessageKey, string> = {
  ...core.en,
  ...chat.en,
  ...settings.en,
  ...settingsIntegrations.en,
  ...workbench.en,
  ...workbenchDevtools.en,
  ...browser.en,
  ...remote.en,
  ...circle.en,
  ...gatewayGovernance.en,
};

const catalogs: Record<Locale, Record<MessageKey, string>> = { zh, en };

export type Translate = (key: MessageKey, ...args: (string | number)[]) => string;

const translatorCache = new Map<string, Translate>();
const MAX_TRANSLATOR_CACHE = 64;

/**
 * @param agent - 当前底层的名称，填进文案里的 `{agent}`（「DeepSeek 想运行这条命令」「正在启动 oh-my-pi…」）。
 */
export function translator(locale: Locale, agent = 'DeepSeek'): Translate {
  const cacheKey = `${locale}\0${agent}`;
  const cached = translatorCache.get(cacheKey);
  if (cached) return cached;
  const catalog = catalogs[locale];
  const fn: Translate = (key, ...args) =>
    catalog[key]
      // {0:file|files}：按第 0 个参数是不是 1 选单数或复数（英文文案用）
      .replace(/\{(\d+):([^|{}]*)\|([^|{}]*)\}/gu, (_, i: string, one: string, many: string) => (Number(args[Number(i)]) === 1 ? one : many))
      .replace(/\{(\d+)\}/gu, (_, i: string) => String(args[Number(i)] ?? ''))
      .replaceAll('{agent}', agent);
  if (translatorCache.size >= MAX_TRANSLATOR_CACHE) {
    const oldestKey = translatorCache.keys().next().value;
    if (oldestKey !== undefined) translatorCache.delete(oldestKey);
  }
  translatorCache.set(cacheKey, fn);
  return fn;
}

export function useT(): Translate {
  const locale = useView((s) => s.locale);
  const agent = useView((s) => s.backends.items.find((b) => b.id === s.backends.active)?.name ?? 'DeepSeek');
  return translator(locale, agent);
}
