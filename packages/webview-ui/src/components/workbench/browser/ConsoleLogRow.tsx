/**
 * 单条控制台日志行组件：支持分组折叠、错误/警告级别高亮、重复计数徽标、`%c` 样式、
 * `console.table` 表格、可展开调用栈以及右键上下文菜单与一键发送 Agent。
 */
import type { BrowserConsoleEntry } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import type { BrowserConsoleObjectEvent } from '../../../store.ts';
import {
  AlertTriangleIcon,
  BanIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleXIcon,
  CopyIcon,
  CornerDownLeftIcon,
  InfoIcon,
  SparklesIcon,
} from '../../icons.tsx';
import {
  formatConsoleStackText,
  formatConsoleTimestamp,
  fullConsoleSourceTooltip,
  shortConsoleSourceLabel,
} from './consoleFilter.ts';
import { ConsoleValueNode } from './ConsoleValueNode.tsx';

export interface ConsoleLogRowProps {
  readonly entry: BrowserConsoleEntry;
  readonly repeatCount: number;
  readonly showTimestamps: boolean;
  readonly readOnly: boolean;
  readonly isGroupExpanded: boolean;
  readonly stackExpanded: boolean;
  readonly copiedId: number | null;
  readonly sentAgentId: number | null;
  readonly consoleObjects: Readonly<Record<string, BrowserConsoleObjectEvent>>;
  readonly onRequestConsoleObject: (objectId: string) => void;
  readonly onToggleGroup: (groupId: number) => void;
  readonly onToggleStack: (entryId: number) => void;
  readonly onCopyText: (entryId: number, text: string) => void;
  readonly onSendErrorToAgent: (entry: BrowserConsoleEntry, repeatCount: number) => void;
  readonly onHideSource: (url: string) => void;
  readonly onClearConsole: () => void;
}

export function ConsoleLogRow({
  entry,
  repeatCount,
  showTimestamps,
  readOnly,
  isGroupExpanded,
  stackExpanded,
  copiedId,
  sentAgentId,
  consoleObjects,
  onRequestConsoleObject,
  onToggleGroup,
  onToggleStack,
  onCopyText,
  onSendErrorToAgent,
  onHideSource,
  onClearConsole,
}: ConsoleLogRowProps) {
  const t = useT();
  const isGroupHeader = entry.kind === 'group' || entry.kind === 'groupCollapsed';
  const hasStack = Boolean(entry.stackTrace && entry.stackTrace.length > 0);
  const depth = entry.groupDepth ?? 0;
  const sourceShort = shortConsoleSourceLabel(entry.source);
  const sourceTitle = fullConsoleSourceTooltip(entry.source);

  const rowToneClass =
    entry.level === 'error'
      ? 'border-red/20 bg-red-tint/45 text-red'
      : entry.level === 'warn'
        ? 'border-orange/20 bg-orange-tint/45 text-orange'
        : entry.kind === 'command'
          ? 'border-line/40 bg-inset/45 text-ink'
          : entry.kind === 'result'
            ? 'border-line/40 bg-canvas/35 text-ink'
            : 'border-line/40 text-ink';

  const isCommandOrResult = entry.kind === 'command' || entry.kind === 'result';

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          data-testid={`console-row-${entry.id}`}
          data-level={entry.level}
          data-kind={entry.kind ?? 'console'}
          style={depth > 0 ? { paddingLeft: `${depth * 14 + 6}px` } : undefined}
          className={cn(
            'group relative flex flex-col border-b px-2 py-0.5 transition-colors hover:bg-hover/40',
            rowToneClass,
          )}
        >
          <div className="flex items-start gap-1.5">
            {/* 行首图标 / 折叠按钮 / 重复次数 */}
            <div className="mt-[2px] flex shrink-0 items-center gap-1">
              {isGroupHeader && entry.groupId !== undefined ? (
                <button
                  type="button"
                  data-testid={`console-group-toggle-${entry.groupId}`}
                  onClick={() => onToggleGroup(entry.groupId!)}
                  className="rounded text-ink-2 hover:bg-hover hover:text-ink"
                >
                  {isGroupExpanded ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />}
                </button>
              ) : hasStack ? (
                <button
                  type="button"
                  data-testid={`console-stack-toggle-${entry.id}`}
                  aria-expanded={stackExpanded}
                  onClick={() => onToggleStack(entry.id)}
                  className="rounded text-ink-3 hover:bg-hover hover:text-ink"
                >
                  {stackExpanded ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />}
                </button>
              ) : null}

              {entry.kind === 'command' ? (
                <ChevronRightIcon className="size-3 text-accent-ink" />
              ) : entry.kind === 'result' ? (
                <CornerDownLeftIcon className="size-3 text-ink-3" />
              ) : entry.level === 'error' ? (
                <CircleXIcon className="size-3 text-red" />
              ) : entry.level === 'warn' ? (
                <AlertTriangleIcon className="size-3 text-orange" />
              ) : entry.level === 'info' ? (
                <InfoIcon className="size-3 text-accent-ink" />
              ) : null}

              {repeatCount > 1 ? (
                <span
                  data-testid="console-repeat-badge"
                  className={cn(
                    'inline-flex min-w-4 items-center justify-center rounded-full px-1 text-micro font-semibold leading-3.5 tabular-nums',
                    entry.level === 'error'
                      ? 'bg-red text-destructive-foreground'
                      : entry.level === 'warn'
                        ? 'bg-orange text-brand-foreground'
                        : 'bg-accent-tint text-accent-ink',
                  )}
                >
                  {repeatCount}
                </span>
              ) : null}

              {showTimestamps ? (
                <span data-testid="console-timestamp" className="text-micro text-ink-3 tabular-nums">
                  {formatConsoleTimestamp(entry.timestamp)}
                </span>
              ) : null}
            </div>

            {/* 主体内容：%c 格式化 / 结构化参数 / 纯文本兜底 */}
            <div className="min-w-0 flex-1 break-all whitespace-pre-wrap">
              {entry.formatted && entry.formatted.length > 0 ? (
                <span className="inline-flex flex-wrap items-start gap-x-0.5">
                  {entry.formatted.map((seg, segIdx) =>
                    seg.arg ? (
                      <ConsoleValueNode
                        key={segIdx}
                        arg={seg.arg}
                        quoted={false}
                        consoleObjects={consoleObjects}
                        onRequestObject={onRequestConsoleObject}
                      />
                    ) : (
                      <span key={segIdx} style={seg.style}>
                        {seg.text}
                      </span>
                    ),
                  )}
                </span>
              ) : entry.args && entry.args.length > 0 ? (
                <span className="inline-flex flex-wrap items-start gap-x-1.5">
                  {entry.args.map((arg, argIdx) => (
                    <ConsoleValueNode
                      key={argIdx}
                      arg={arg}
                      quoted={isCommandOrResult}
                      consoleObjects={consoleObjects}
                      onRequestObject={onRequestConsoleObject}
                    />
                  ))}
                </span>
              ) : (
                <span>{entry.text}</span>
              )}
            </div>

            {/* 右侧源码定位、一键发给 Agent 与悬浮快捷复制 */}
            <div className="flex shrink-0 items-center gap-1">
              {sourceShort ? (
                <button
                  type="button"
                  title={sourceTitle}
                  onClick={() => onCopyText(entry.id, sourceTitle ?? sourceShort)}
                  className="max-w-36 truncate text-micro text-ink-3 underline-offset-2 hover:text-ink hover:underline tabular-nums"
                >
                  {sourceShort}
                </button>
              ) : null}
              {entry.level === 'error' && entry.kind !== 'command' && !readOnly ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid={`console-send-error-${entry.id}`}
                  data-sent={sentAgentId === entry.id ? 'true' : undefined}
                  onClick={() => onSendErrorToAgent(entry, repeatCount)}
                  className={cn(
                    'gap-1 px-1.5 text-micro',
                    sentAgentId === entry.id
                      ? 'bg-green-tint/70 text-green hover:bg-green-tint hover:text-green'
                      : 'text-accent-ink hover:bg-accent-tint/70 hover:text-accent-ink',
                  )}
                >
                  {sentAgentId === entry.id ? <CheckIcon className="size-3" /> : <SparklesIcon className="size-3" />}
                  <span>
                    {sentAgentId === entry.id ? t('wb.browser.devtools.sentToAgent') : t('wb.browser.devtools.sendToAgent')}
                  </span>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('wb.browser.consoleCopyMessage')}
                title={t('wb.browser.consoleCopyMessage')}
                onClick={() => onCopyText(entry.id, entry.text)}
                className="opacity-0 transition-opacity group-hover:opacity-100 [@media(hover:none)]:opacity-100 text-ink-3 hover:text-ink"
              >
                {copiedId === entry.id ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
              </Button>
            </div>
          </div>

          {/* console.table 表格视图 */}
          {entry.table ? (
            <div
              data-testid={`console-table-${entry.id}`}
              className="mt-1 ml-4 overflow-hidden rounded-md border border-line/70 bg-surface/85"
            >
              <Table className="text-micro">
                <TableHeader>
                  <TableRow className="border-line/70 hover:bg-transparent">
                    {entry.table.columns.map((col) => (
                      <TableHead key={col} className="h-6 px-2 py-0.5 text-micro font-semibold text-ink-2">
                        {col}
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {entry.table.rows.map((row, rIdx) => (
                    <TableRow key={rIdx} className="border-line/50">
                      {entry.table!.columns.map((col) => (
                        <TableCell key={col} className="px-2 py-0.5 font-mono text-micro text-ink">
                          {row[col] ?? ''}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : null}

          {/* 可展开调用堆栈 */}
          {hasStack && stackExpanded ? (
            <div
              data-testid={`console-stack-${entry.id}`}
              className="mt-1 ml-4 space-y-0.5 border-l border-line/60 pl-2 text-micro text-ink-2"
            >
              {entry.stackTrace!.map((frame, fIdx) => (
                <div key={fIdx} className="flex items-baseline justify-between gap-2">
                  <span className="truncate">{frame.functionName || '(anonymous)'}</span>
                  <span className="shrink-0 text-micro text-ink-3 tabular-nums">{shortConsoleSourceLabel(frame)}</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </ContextMenuTrigger>

      <ContextMenuContent className="w-48">
        {entry.level === 'error' && entry.kind !== 'command' && !readOnly ? (
          <ContextMenuItem onClick={() => onSendErrorToAgent(entry, repeatCount)}>
            <SparklesIcon className="size-3.5" />
            <span>{t('wb.browser.devtools.sendToAgent')}</span>
          </ContextMenuItem>
        ) : null}
        <ContextMenuItem onClick={() => onCopyText(entry.id, entry.text)}>
          <CopyIcon className="size-3.5" />
          <span>{t('wb.browser.consoleCopyMessage')}</span>
        </ContextMenuItem>
        {hasStack ? (
          <ContextMenuItem onClick={() => onCopyText(entry.id, `${entry.text}\n${formatConsoleStackText(entry.stackTrace!)}`)}>
            <CopyIcon className="size-3.5" />
            <span>{t('wb.browser.consoleCopyStack')}</span>
          </ContextMenuItem>
        ) : null}
        {entry.source?.url ? (
          <ContextMenuItem onClick={() => onHideSource(entry.source!.url)}>
            <BanIcon className="size-3.5" />
            <span className="truncate">{t('wb.browser.consoleHideSource', sourceShort ?? entry.source.url)}</span>
          </ContextMenuItem>
        ) : null}
        <ContextMenuSeparator />
        <ContextMenuItem onClick={onClearConsole}>
          <BanIcon className="size-3.5" />
          <span>{t('wb.browser.consoleClear')}</span>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
