/**
 * 浏览器控制台筛选、分组折叠、重复消息合并与源码位置格式化辅助工具。
 */
import type { BrowserConsoleEntry, BrowserConsoleStackFrame } from '@harness-deck/shared';

export interface ConsoleLevelVisibility {
  readonly verbose: boolean;
  readonly info: boolean;
  readonly warn: boolean;
  readonly error: boolean;
}

export const DEFAULT_CONSOLE_LEVELS: ConsoleLevelVisibility = {
  verbose: false,
  info: true,
  warn: true,
  error: true,
};

export const ALL_CONSOLE_LEVELS: ConsoleLevelVisibility = {
  verbose: true,
  info: true,
  warn: true,
  error: true,
};

export interface ParsedConsoleFilter {
  readonly regex?: RegExp;
  readonly regexError: boolean;
  readonly includeTerms: readonly string[];
  readonly excludeTerms: readonly string[];
}

export interface DisplayConsoleRow {
  readonly entry: BrowserConsoleEntry;
  readonly repeatCount: number;
}

export function formatConsoleTimestamp(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const mmm = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${mmm}`;
}

export function shortConsoleSourceLabel(frame: BrowserConsoleStackFrame | undefined): string | undefined {
  if (!frame) return undefined;
  const raw = frame.url.trim();
  let file = raw;
  if (raw) {
    try {
      const parsed = new URL(raw);
      const last = parsed.pathname.split('/').filter(Boolean).pop();
      file = last || parsed.hostname || raw;
    } catch {
      file = raw.split(/[\\/]/u).pop() || raw;
    }
  } else {
    file = '<anonymous>';
  }
  return frame.lineNumber > 0 ? `${file}:${frame.lineNumber}` : file;
}

export function fullConsoleSourceTooltip(frame: BrowserConsoleStackFrame | undefined): string | undefined {
  if (!frame) return undefined;
  const base = frame.url || '<anonymous>';
  if (frame.lineNumber <= 0) return base;
  return frame.columnNumber > 0 ? `${base}:${frame.lineNumber}:${frame.columnNumber}` : `${base}:${frame.lineNumber}`;
}

export function formatConsoleStackText(frames: readonly BrowserConsoleStackFrame[]): string {
  return frames
    .map((f) => {
      const loc = f.url ? `${f.url}:${f.lineNumber}:${f.columnNumber}` : `:${f.lineNumber}:${f.columnNumber}`;
      return `    at ${f.functionName || '(anonymous)'} (${loc})`;
    })
    .join('\n');
}

export function matchesConsoleLevel(entry: BrowserConsoleEntry, vis: ConsoleLevelVisibility): boolean {
  if (entry.level === 'error') return vis.error;
  if (entry.level === 'warn') return vis.warn;
  if (entry.level === 'debug') return vis.verbose;
  return vis.info;
}

export function parseConsoleFilter(query: string, regexMode: boolean): ParsedConsoleFilter {
  const trimmed = query.trim();
  if (!trimmed) {
    return { regexError: false, includeTerms: [], excludeTerms: [] };
  }
  if (regexMode) {
    try {
      return { regex: new RegExp(trimmed, 'iu'), regexError: false, includeTerms: [], excludeTerms: [] };
    } catch {
      return { regexError: true, includeTerms: [], excludeTerms: [] };
    }
  }
  const includeTerms: string[] = [];
  const excludeTerms: string[] = [];
  for (const token of trimmed.split(/\s+/u)) {
    if (token.startsWith('-') && token.length > 1) {
      excludeTerms.push(token.slice(1).toLowerCase());
    } else {
      includeTerms.push(token.toLowerCase());
    }
  }
  return { regexError: false, includeTerms, excludeTerms };
}

export function entryMatchesConsoleFilter(entry: BrowserConsoleEntry, filter: ParsedConsoleFilter): boolean {
  if (filter.regexError) return false;
  if (!filter.regex && filter.includeTerms.length === 0 && filter.excludeTerms.length === 0) {
    return true;
  }
  const tableText = entry.table
    ? `${entry.table.columns.join(' ')} ${entry.table.rows.map((r) => Object.values(r).join(' ')).join(' ')}`
    : '';
  if (filter.regex) {
    return (
      filter.regex.test(entry.text) ||
      (entry.source?.url ? filter.regex.test(entry.source.url) : false) ||
      (tableText ? filter.regex.test(tableText) : false)
    );
  }
  const lower = `${entry.text} ${entry.source?.url ?? ''} ${tableText}`.toLowerCase();
  for (const inc of filter.includeTerms) {
    if (!lower.includes(inc)) return false;
  }
  for (const exc of filter.excludeTerms) {
    if (lower.includes(exc)) return false;
  }
  return true;
}

export function buildDisplayConsoleRows(options: {
  readonly logs: readonly BrowserConsoleEntry[];
  readonly collapsedGroups: ReadonlySet<number>;
  readonly levels: ConsoleLevelVisibility;
  readonly hiddenSources: readonly string[];
  readonly parsedFilter: ParsedConsoleFilter;
  readonly groupSimilar: boolean;
}): readonly DisplayConsoleRow[] {
  const { logs, collapsedGroups, levels, hiddenSources, parsedFilter, groupSimilar } = options;
  const groupParents = new Map<number, number | undefined>();
  for (const entry of logs) {
    if (entry.groupId !== undefined) {
      groupParents.set(entry.groupId, entry.parentGroupId);
    }
  }
  const isCollapsedByAncestor = (entry: BrowserConsoleEntry): boolean => {
    let parentId = entry.parentGroupId;
    let guard = 0;
    while (parentId !== undefined && guard < 32) {
      if (collapsedGroups.has(parentId)) return true;
      parentId = groupParents.get(parentId);
      guard += 1;
    }
    return false;
  };

  const hiddenSet = new Set(hiddenSources);
  const visible: BrowserConsoleEntry[] = [];
  for (const entry of logs) {
    if (isCollapsedByAncestor(entry)) continue;
    if (!matchesConsoleLevel(entry, levels)) continue;
    if (entry.source?.url && hiddenSet.has(entry.source.url)) continue;
    if (!entryMatchesConsoleFilter(entry, parsedFilter)) continue;
    visible.push(entry);
  }

  if (!groupSimilar) {
    return visible.map((entry) => ({ entry, repeatCount: 1 }));
  }

  const merged: { entry: BrowserConsoleEntry; repeatCount: number }[] = [];
  for (const entry of visible) {
    const prev = merged.at(-1);
    const canMerge =
      prev &&
      entry.kind !== 'command' &&
      entry.kind !== 'result' &&
      entry.kind !== 'group' &&
      entry.kind !== 'groupCollapsed' &&
      prev.entry.kind !== 'command' &&
      prev.entry.kind !== 'result' &&
      prev.entry.kind !== 'group' &&
      prev.entry.kind !== 'groupCollapsed' &&
      prev.entry.level === entry.level &&
      (prev.entry.kind ?? 'console') === (entry.kind ?? 'console') &&
      prev.entry.text === entry.text &&
      (prev.entry.source?.url ?? '') === (entry.source?.url ?? '') &&
      (prev.entry.source?.lineNumber ?? 0) === (entry.source?.lineNumber ?? 0) &&
      (prev.entry.groupDepth ?? 0) === (entry.groupDepth ?? 0);
    if (canMerge) {
      prev.repeatCount += 1;
      prev.entry = { ...prev.entry, timestamp: entry.timestamp };
    } else {
      merged.push({ entry, repeatCount: 1 });
    }
  }
  return merged;
}
