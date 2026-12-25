/**
 * 多 Worktree 活跃开发端口聚合浮层（F7）：
 * - 当没有检测到活跃端口时不渲染，保持 Halo 安静精简的顶栏与状态栏；
 * - 有端口时显示绿色实时指示点与端口计数（`tabular-nums`）；
 * - Popover 按 worktree 分组展示分支徽章、端口、来源标签以及内置浏览器 / 外部打开 / 复制 URL 操作。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ActivePortEntry } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { copyTextToClipboard } from '../lib/clipboard.ts';
import { cn } from '../lib/utils.ts';
import { setRightPanelOpen, useView } from '../store.ts';
import { postToHost } from '../vscode.ts';
import { useT, type MessageKey } from '../i18n.ts';
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  FolderIcon,
  GitBranchIcon,
  GlobeIcon,
  RefreshIcon,
} from './icons.tsx';

interface PortGroup {
  readonly worktreePath: string;
  readonly worktreeName: string;
  readonly branch?: string;
  readonly entries: readonly ActivePortEntry[];
}

function groupPortsByWorktree(items: readonly ActivePortEntry[]): readonly PortGroup[] {
  const map = new Map<
    string,
    { worktreePath: string; worktreeName: string; branch?: string; entries: ActivePortEntry[] }
  >();
  for (const item of items) {
    let group = map.get(item.worktreePath);
    if (!group) {
      group = {
        worktreePath: item.worktreePath,
        worktreeName: item.worktreeName || item.worktreePath,
        ...(item.branch ? { branch: item.branch } : {}),
        entries: [],
      };
      map.set(item.worktreePath, group);
    } else if (!group.branch && item.branch) {
      group.branch = item.branch;
    }
    group.entries.push(item);
  }
  const groups = [...map.values()];
  groups.sort(
    (a, b) => a.worktreeName.localeCompare(b.worktreeName) || a.worktreePath.localeCompare(b.worktreePath),
  );
  for (const group of groups) {
    group.entries.sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));
  }
  return groups;
}

function portEntryKey(entry: ActivePortEntry): string {
  return `${entry.worktreePath}:${entry.protocol}:${entry.host}:${entry.port}:${entry.terminalId ?? ''}`;
}

export function PortsPopover({
  compact = false,
  className,
}: {
  readonly compact?: boolean;
  readonly className?: string;
}) {
  const t = useT();
  const ports = useView((s) => s.ports);
  const [open, setOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | undefined>(undefined);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(
    () => () => {
      clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const groups = useMemo(() => groupPortsByWorktree(ports.items), [ports.items]);

  if (ports.items.length === 0) return null;

  const count = ports.items.length;

  const handleCopy = (entry: ActivePortEntry) => {
    const key = portEntryKey(entry);
    void copyTextToClipboard(entry.url).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedKey((current) => (current === key ? undefined : current));
      }, 1_500);
    });
  };

  const handleOpenInBrowser = (entry: ActivePortEntry) => {
    setRightPanelOpen(true, 'browser');
    postToHost({ type: 'browserLaunch', payload: { url: entry.url } });
    setOpen(false);
  };

  const handleOpenExternal = (entry: ActivePortEntry) => {
    postToHost({ type: 'openExternal', payload: { url: entry.url } });
  };

  const handleRefresh = () => {
    postToHost({ type: 'refreshPorts', payload: {} });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="ports-popover-trigger"
          aria-label={t('ports.triggerAria', count)}
          title={t('ports.title')}
          className={cn(
            'shrink-0 gap-1.5 text-caption text-ink-2 hover:bg-hover hover:text-ink',
            compact ? 'px-2' : 'px-2',
            className,
          )}
        >
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-green" />
          <span className="tabular-nums">{t('ports.trigger', count)}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align={compact ? 'start' : 'end'}
        side={compact ? 'top' : 'bottom'}
        className="w-80 p-0"
        data-testid="ports-popover-content"
      >
        <div className="flex items-center justify-between gap-2 border-b border-line/65 px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-green" />
            <span className="truncate text-caption font-semibold text-ink">{t('ports.title')}</span>
            <span className="rounded-full bg-field px-1.5 py-0.5 text-micro font-medium text-ink-2 tabular-nums">
              {count}
            </span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="ports-refresh-btn"
            aria-label={t('ports.refresh')}
            title={t('ports.refresh')}
            className="text-ink-2 hover:text-ink"
            onClick={handleRefresh}
          >
            <RefreshIcon className="size-3.5" />
          </Button>
        </div>

        <ScrollArea className="max-h-72">
          <div className="flex flex-col divide-y divide-line/55">
            {groups.map((group) => (
              <div
                key={group.worktreePath}
                className="flex flex-col gap-1 px-2 py-2"
                data-testid="ports-worktree-group"
                data-worktree-path={group.worktreePath}
              >
                <div className="flex min-w-0 items-center gap-1.5 px-1.5 pb-0.5" title={group.worktreePath}>
                  <FolderIcon className="size-3 shrink-0 text-ink-3" />
                  <span className="min-w-0 truncate text-caption font-medium text-ink-2">
                    {group.worktreeName}
                  </span>
                  {group.branch ? (
                    <span
                      className="ml-auto inline-flex max-w-28 shrink-0 items-center gap-1 rounded-full bg-field px-1.5 py-0.5 font-mono text-micro text-ink-3"
                      data-testid="ports-worktree-branch"
                    >
                      <GitBranchIcon className="size-2.5 shrink-0" />
                      <span className="truncate">{group.branch}</span>
                    </span>
                  ) : null}
                </div>

                <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                  {group.entries.map((entry) => {
                    const rowKey = portEntryKey(entry);
                    const isCopied = copiedKey === rowKey;
                    const label =
                      entry.terminalTitle ||
                      entry.processName ||
                      t(`ports.source.${entry.source}` as MessageKey);
                    return (
                      <li
                        key={rowKey}
                        data-testid={`ports-row-${entry.port}`}
                        className="flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 transition-colors hover:bg-hover/70"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-1.5" title={entry.url}>
                          <span className="shrink-0 font-mono text-caption font-semibold text-ink tabular-nums">
                            :{entry.port}
                          </span>
                          <span className="min-w-0 truncate text-caption text-ink-3">{label}</span>
                        </div>
                        <div className="flex shrink-0 items-center gap-0.5">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            data-testid={`ports-open-browser-${entry.port}`}
                            aria-label={t('ports.openBrowser')}
                            title={t('ports.openBrowser')}
                            className="text-ink-2 hover:text-ink"
                            onClick={() => handleOpenInBrowser(entry)}
                          >
                            <GlobeIcon className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            data-testid={`ports-open-external-${entry.port}`}
                            aria-label={t('ports.openExternal')}
                            title={t('ports.openExternal')}
                            className="text-ink-2 hover:text-ink"
                            onClick={() => handleOpenExternal(entry)}
                          >
                            <ExternalLinkIcon className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            data-testid={`ports-copy-${entry.port}`}
                            aria-label={isCopied ? t('ports.copied') : t('ports.copyUrl')}
                            title={isCopied ? t('ports.copied') : t('ports.copyUrl')}
                            className={cn(
                              isCopied ? 'text-green hover:text-green' : 'text-ink-2 hover:text-ink',
                            )}
                            onClick={() => handleCopy(entry)}
                          >
                            {isCopied ? (
                              <CheckIcon className="size-3.5" />
                            ) : (
                              <CopyIcon className="size-3.5" />
                            )}
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  );
}
