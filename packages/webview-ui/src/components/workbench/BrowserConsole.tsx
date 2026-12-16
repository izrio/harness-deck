/**
 * 对标 Chrome DevTools 的内置浏览器控制台（BrowserConsole）：
 * - 工具栏：清空（BanIcon / Ctrl+L / Cmd+K）、过滤输入（支持 `-排除` 与正则 `.*`）、
 *   级别多选筛选（Errors / Warnings / Info / Verbose）、错误/警告计数快捷过滤、设置弹层（Preserve log / 时间戳 / 合并重复）；
 * - 日志流：分组折叠（group / groupCollapsed）、连续重复计数徽标、`%c` 安全样式渲染、`console.table` 表格、
 *   可展开调用栈、可懒加载任意层级的 RemoteObject 对象树、右键上下文菜单与智能贴底滚动；
 * - 多行 REPL：Enter 执行、Shift+Enter 换行、首尾行历史上下键回溯、`$0` 当前元素联动、无副作用属性补全弹窗。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { copyTextToClipboard } from '../../lib/clipboard.ts';
import type { BrowserConsoleEntry, BrowserDomElement } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../../i18n.ts';
import { formatConsoleErrorForAgent } from '../../lib/devtoolsFormat.ts';
import { cn } from '../../lib/utils.ts';
import { injectAnnotationToComposer, type BrowserConsoleObjectEvent } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  BanIcon,
  ChevronDownIcon,
  CircleXIcon,
  CloseIcon,
  RegexIcon,
  SearchIcon,
  SettingsIcon,
} from '../icons.tsx';
import {
  ALL_CONSOLE_LEVELS,
  buildDisplayConsoleRows,
  DEFAULT_CONSOLE_LEVELS,
  formatConsoleStackText,
  parseConsoleFilter,
  type ConsoleLevelVisibility,
} from './browser/consoleFilter.ts';
import { ConsoleLogRow } from './browser/ConsoleLogRow.tsx';
import { ConsoleRepl } from './browser/ConsoleRepl.tsx';

export type { ConsoleLevelVisibility } from './browser/consoleFilter.ts';

const BOTTOM_STICK_THRESHOLD_PX = 32;

export interface BrowserConsoleProps {
  readonly logs: readonly BrowserConsoleEntry[];
  readonly preserveLog: boolean;
  readonly running: boolean;
  readonly readOnly: boolean;
  readonly selectedElement?: BrowserDomElement;
  readonly pageUrl?: string;
  readonly pageTitle?: string;
  readonly consoleObjects: Readonly<Record<string, BrowserConsoleObjectEvent>>;
  readonly onRequestConsoleObject: (objectId: string) => void;
}

export function BrowserConsole({
  logs,
  preserveLog,
  running,
  readOnly,
  selectedElement,
  pageUrl,
  pageTitle,
  consoleObjects,
  onRequestConsoleObject,
}: BrowserConsoleProps) {
  const t = useT();
  const [filterQuery, setFilterQuery] = useState('');
  const [regexMode, setRegexMode] = useState(false);
  const [levels, setLevels] = useState<ConsoleLevelVisibility>(DEFAULT_CONSOLE_LEVELS);
  const [showTimestamps, setShowTimestamps] = useState(false);
  const [groupSimilar, setGroupSimilar] = useState(true);
  const [hiddenSources, setHiddenSources] = useState<readonly string[]>([]);
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<number>>(() => new Set());
  const [expandedStacks, setExpandedStacks] = useState<ReadonlySet<number>>(() => new Set());
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [sentAgentId, setSentAgentId] = useState<number | null>(null);
  const sentAgentTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [stickToBottom, setStickToBottom] = useState(true);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);

  const seenCollapsedGroupIdsRef = useRef<Set<number>>(new Set());
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  // 自动折叠新增的 `console.groupCollapsed` 分组
  useEffect(() => {
    const newlyCollapsed: number[] = [];
    for (const entry of logs) {
      if (
        entry.kind === 'groupCollapsed' &&
        entry.groupId !== undefined &&
        !seenCollapsedGroupIdsRef.current.has(entry.groupId)
      ) {
        seenCollapsedGroupIdsRef.current.add(entry.groupId);
        newlyCollapsed.push(entry.groupId);
      }
    }
    if (newlyCollapsed.length > 0) {
      setCollapsedGroups((prev) => {
        const next = new Set(prev);
        for (const id of newlyCollapsed) next.add(id);
        return next;
      });
    }
  }, [logs]);

  // 监控 ScrollArea 滚动容器，判断用户是否主动上翻
  useEffect(() => {
    const root = scrollContainerRef.current;
    const viewport = root?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (!viewport) return;
    const onScroll = () => {
      const distanceFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
      const atBottom = distanceFromBottom <= BOTTOM_STICK_THRESHOLD_PX;
      setStickToBottom(atBottom);
      if (atBottom) setHasUnreadBelow(false);
    };
    viewport.addEventListener('scroll', onScroll, { passive: true });
    return () => viewport.removeEventListener('scroll', onScroll);
  }, []);

  const errorCount = useMemo(() => logs.filter((e) => e.level === 'error').length, [logs]);
  const warnCount = useMemo(() => logs.filter((e) => e.level === 'warn').length, [logs]);
  const parsedFilter = useMemo(() => parseConsoleFilter(filterQuery, regexMode), [filterQuery, regexMode]);

  const displayRows = useMemo(
    () =>
      buildDisplayConsoleRows({
        logs,
        collapsedGroups,
        levels,
        hiddenSources,
        parsedFilter,
        groupSimilar,
      }),
    [logs, collapsedGroups, levels, hiddenSources, parsedFilter, groupSimilar],
  );

  useEffect(() => {
    if (stickToBottom) {
      bottomRef.current?.scrollIntoView?.({ block: 'end' });
    } else if (logs.length > 0) {
      setHasUnreadBelow(true);
    }
  }, [logs.length, stickToBottom]);

  const jumpToBottom = () => {
    setStickToBottom(true);
    setHasUnreadBelow(false);
    bottomRef.current?.scrollIntoView?.({ block: 'end' });
  };

  const clearConsole = () => {
    setCollapsedGroups(new Set());
    setExpandedStacks(new Set());
    seenCollapsedGroupIdsRef.current.clear();
    postToHost({ type: 'browserClearConsole', payload: {} });
  };

  const copyEntryText = (entryId: number, text: string) => {
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopiedId(entryId);
      setTimeout(() => setCopiedId((prev) => (prev === entryId ? null : prev)), 1_200);
    });
  };

  useEffect(
    () => () => {
      if (sentAgentTimerRef.current) clearTimeout(sentAgentTimerRef.current);
    },
    [],
  );

  const sendErrorToAgent = (entry: BrowserConsoleEntry, repeatCount: number) => {
    if (readOnly) return;
    const topFrame = entry.source ?? entry.stackTrace?.[0];
    const stackText = entry.stackTrace?.length ? formatConsoleStackText(entry.stackTrace) : undefined;
    const formatted = formatConsoleErrorForAgent(
      {
        id: `cerr-${entry.id}`,
        text: entry.text,
        url: topFrame?.url ?? '',
        line: topFrame?.lineNumber ?? 0,
        column: topFrame?.columnNumber ?? 0,
        ...(stackText ? { stack: stackText } : {}),
        count: Math.max(1, repeatCount),
        timestamp: entry.timestamp,
      },
      {
        ...(pageUrl ? { url: pageUrl } : {}),
        ...(pageTitle ? { title: pageTitle } : {}),
      },
    );
    injectAnnotationToComposer({ text: formatted });
    setSentAgentId(entry.id);
    if (sentAgentTimerRef.current) clearTimeout(sentAgentTimerRef.current);
    sentAgentTimerRef.current = setTimeout(() => {
      sentAgentTimerRef.current = undefined;
      setSentAgentId(null);
    }, 1_600);
  };

  const levelSummaryLabel = useMemo(() => {
    if (levels.verbose && levels.info && levels.warn && levels.error) return t('wb.browser.consoleLevelsAll');
    if (!levels.verbose && levels.info && levels.warn && levels.error) return t('wb.browser.consoleLevelsDefault');
    const picked: string[] = [];
    if (levels.error) picked.push(t('wb.browser.consoleLevelError'));
    if (levels.warn) picked.push(t('wb.browser.consoleLevelWarn'));
    if (levels.info) picked.push(t('wb.browser.consoleLevelInfo'));
    if (levels.verbose) picked.push(t('wb.browser.consoleLevelVerbose'));
    if (picked.length === 1) return picked[0]!;
    return t('wb.browser.consoleLevelsCustom');
  }, [levels, t]);

  const toggleGroup = (groupId: number) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const toggleStack = (entryId: number) => {
    setExpandedStacks((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  };

  const isolateErrorLevel = () => {
    setLevels((prev) =>
      prev.error && !prev.warn && !prev.info && !prev.verbose
        ? DEFAULT_CONSOLE_LEVELS
        : { verbose: false, info: false, warn: false, error: true },
    );
  };

  const isolateWarnLevel = () => {
    setLevels((prev) =>
      prev.warn && !prev.error && !prev.info && !prev.verbose
        ? DEFAULT_CONSOLE_LEVELS
        : { verbose: false, info: false, warn: true, error: false },
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="browser-console-drawer">
      {/* Chrome 风格控制台工具栏（严格统一 size="xs" / "icon-xs"） */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b border-line/60 bg-inset/45 px-1.5 py-1">
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="console-clear-btn"
            aria-label={t('wb.browser.consoleClear')}
            title={`${t('wb.browser.consoleClear')} (Ctrl+L)`}
            onClick={clearConsole}
            className="shrink-0 text-ink-3 hover:bg-hover hover:text-ink"
          >
            <BanIcon className="size-3.5" />
          </Button>

          <div className="relative min-w-24 flex-1">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-ink-3" />
            <Input
              size="xs"
              data-testid="console-filter-input"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder={t('wb.browser.consoleFilterPlaceholder')}
              aria-label={t('wb.browser.consoleFilterPlaceholder')}
              className={cn(
                'bg-surface/85 pl-6 font-mono text-caption',
                filterQuery && 'pr-6',
                parsedFilter.regexError && 'border-red focus-visible:ring-red/40',
              )}
            />
            {filterQuery ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('common.close')}
                onClick={() => setFilterQuery('')}
                className="absolute top-0 right-0 text-ink-3 hover:text-ink"
              >
                <CloseIcon className="size-3" />
              </Button>
            ) : null}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="console-regex-toggle"
            aria-label={t('wb.browser.consoleRegex')}
            title={t('wb.browser.consoleRegex')}
            aria-pressed={regexMode}
            onClick={() => setRegexMode((v) => !v)}
            className={cn(
              'shrink-0 text-ink-3 hover:bg-hover hover:text-ink',
              regexMode && 'bg-accent-tint text-accent-ink hover:bg-accent-tint',
            )}
          >
            <RegexIcon className="size-3" />
          </Button>

          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="console-level-trigger"
                aria-label={t('wb.browser.consoleLevels')}
                className="shrink-0 gap-1 px-1.5 text-caption text-ink-2 hover:bg-hover hover:text-ink"
              >
                <span className="truncate">{levelSummaryLabel}</span>
                <ChevronDownIcon className="size-3 text-ink-3" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" sideOffset={4} className="w-48 p-2">
              <div className="mb-1.5 flex items-center justify-between border-b border-line/60 pb-1">
                <span className="text-caption font-semibold text-ink">{t('wb.browser.consoleLevels')}</span>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="console-level-preset-default"
                    onClick={() => setLevels(DEFAULT_CONSOLE_LEVELS)}
                    className="px-1 text-micro text-ink-3 hover:text-ink"
                  >
                    {t('wb.browser.consoleLevelsDefault')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="console-level-preset-all"
                    onClick={() => setLevels(ALL_CONSOLE_LEVELS)}
                    className="px-1 text-micro text-ink-3 hover:text-ink"
                  >
                    {t('wb.browser.consoleAll')}
                  </Button>
                </div>
              </div>
              <div className="flex flex-col gap-1.5">
                {([
                  ['error', 'wb.browser.consoleLevelError', 'text-red'],
                  ['warn', 'wb.browser.consoleLevelWarn', 'text-orange'],
                  ['info', 'wb.browser.consoleLevelInfo', 'text-accent-ink'],
                  ['verbose', 'wb.browser.consoleLevelVerbose', 'text-ink-3'],
                ] as const).map(([key, labelKey, tone]) => (
                  <Label key={key} className="flex cursor-pointer items-center gap-2 text-caption font-normal text-ink">
                    <Checkbox
                      data-testid={`console-level-check-${key}`}
                      checked={levels[key]}
                      onCheckedChange={(checked) =>
                        setLevels((prev) => ({ ...prev, [key]: checked === true }))
                      }
                    />
                    <span className={tone}>{t(labelKey)}</span>
                  </Label>
                ))}
              </div>
            </PopoverContent>
          </Popover>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {errorCount > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="console-error-count"
              onClick={isolateErrorLevel}
              title={t('wb.browser.consoleLevelError')}
              className={cn(
                'gap-1 px-1.5 font-mono text-micro text-red tabular-nums hover:bg-red-tint/70',
                levels.error && !levels.warn && !levels.info && !levels.verbose && 'bg-red-tint',
              )}
            >
              <CircleXIcon className="size-3" />
              <span>{errorCount}</span>
            </Button>
          ) : null}

          {warnCount > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="console-warn-count"
              onClick={isolateWarnLevel}
              title={t('wb.browser.consoleLevelWarn')}
              className={cn(
                'gap-1 px-1.5 font-mono text-micro text-orange tabular-nums hover:bg-orange-tint/70',
                levels.warn && !levels.error && !levels.info && !levels.verbose && 'bg-orange-tint',
              )}
            >
              <AlertTriangleIcon className="size-3" />
              <span>{warnCount}</span>
            </Button>
          ) : null}

          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid="console-settings-trigger"
                aria-label={t('wb.browser.consoleSettings')}
                title={t('wb.browser.consoleSettings')}
                className="text-ink-3 hover:bg-hover hover:text-ink"
              >
                <SettingsIcon className="size-3.5" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" sideOffset={4} className="w-56 p-2.5">
              <div className="mb-2 border-b border-line/60 pb-1 text-caption font-semibold text-ink">
                {t('wb.browser.consoleSettings')}
              </div>
              <div className="flex flex-col gap-2">
                <Label className="flex cursor-pointer items-center gap-2 text-caption font-normal text-ink">
                  <Checkbox
                    data-testid="console-setting-preserve"
                    checked={preserveLog}
                    disabled={readOnly}
                    onCheckedChange={(checked) =>
                      postToHost({
                        type: 'browserSetConsoleOptions',
                        payload: { preserveLog: checked === true },
                      })
                    }
                  />
                  <span>{t('wb.browser.consolePreserveLog')}</span>
                </Label>
                <Label className="flex cursor-pointer items-center gap-2 text-caption font-normal text-ink">
                  <Checkbox
                    data-testid="console-setting-timestamps"
                    checked={showTimestamps}
                    onCheckedChange={(checked) => setShowTimestamps(checked === true)}
                  />
                  <span>{t('wb.browser.consoleTimestamps')}</span>
                </Label>
                <Label className="flex cursor-pointer items-center gap-2 text-caption font-normal text-ink">
                  <Checkbox
                    data-testid="console-setting-group-similar"
                    checked={groupSimilar}
                    onCheckedChange={(checked) => setGroupSimilar(checked === true)}
                  />
                  <span>{t('wb.browser.consoleGroupSimilar')}</span>
                </Label>
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </div>

      {/* 已隐藏来源恢复条 */}
      {hiddenSources.length > 0 ? (
        <div className="flex shrink-0 items-center justify-between border-b border-line/50 bg-inset/60 px-2 py-0.5 text-micro text-ink-3">
          <button
            type="button"
            onClick={() => setHiddenSources([])}
            className="text-left hover:text-ink hover:underline"
          >
            {t('wb.browser.consoleHiddenSources', hiddenSources.length)}
          </button>
        </div>
      ) : null}

      {/* 日志流主区域 */}
      <div ref={scrollContainerRef} className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <ScrollArea className="min-h-0 flex-1">
          <div className="font-mono text-caption leading-[18px]">
            {logs.length === 0 ? (
              <div className="py-6 text-center font-sans text-caption text-ink-3">
                {t('wb.browser.consoleEmpty')}
              </div>
            ) : displayRows.length === 0 ? (
              <div className="py-6 text-center font-sans text-caption text-ink-3">
                {t('wb.browser.consoleNoMatch')}
              </div>
            ) : (
              displayRows.map(({ entry, repeatCount }) => (
                <ConsoleLogRow
                  key={entry.id}
                  entry={entry}
                  repeatCount={repeatCount}
                  showTimestamps={showTimestamps}
                  readOnly={readOnly}
                  isGroupExpanded={entry.groupId !== undefined && !collapsedGroups.has(entry.groupId)}
                  stackExpanded={expandedStacks.has(entry.id)}
                  copiedId={copiedId}
                  sentAgentId={sentAgentId}
                  consoleObjects={consoleObjects}
                  onRequestConsoleObject={onRequestConsoleObject}
                  onToggleGroup={toggleGroup}
                  onToggleStack={toggleStack}
                  onCopyText={copyEntryText}
                  onSendErrorToAgent={sendErrorToAgent}
                  onHideSource={(url) =>
                    setHiddenSources((prev) => (prev.includes(url) ? prev : [...prev, url]))
                  }
                  onClearConsole={clearConsole}
                />
              ))
            )}
            <div ref={bottomRef} />
          </div>
        </ScrollArea>

        {hasUnreadBelow ? (
          <div className="pointer-events-none absolute right-3 bottom-2 flex justify-end">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              data-testid="console-jump-bottom"
              onClick={jumpToBottom}
              className="pointer-events-auto gap-1 rounded-full shadow-raised"
            >
              <ArrowDownIcon className="size-3" />
              <span>{t('wb.browser.consoleJumpBottom')}</span>
            </Button>
          </div>
        ) : null}
      </div>

      {/* 增强型多行 REPL + 补全浮层 + $0 元素联动 */}
      <ConsoleRepl
        running={running}
        readOnly={readOnly}
        {...(selectedElement ? { selectedElement } : {})}
        onClearConsole={clearConsole}
        onEvaluated={() => {
          setStickToBottom(true);
          setHasUnreadBelow(false);
        }}
      />
    </div>
  );
}
