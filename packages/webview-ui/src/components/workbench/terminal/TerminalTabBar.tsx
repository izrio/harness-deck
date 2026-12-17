import type { MutableRefObject } from 'react';
import type { TerminalSessionView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import {
  ChevronDownIcon,
  CloseIcon,
  FolderIcon,
  PencilIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  SplitHorizontalIcon,
  TrashIcon,
} from '../../icons.tsx';
import { buildTerminalTooltip } from './xtermTheme.ts';

export interface TerminalFolderOption {
  readonly path: string;
  readonly name: string;
  readonly current: boolean;
}

export interface TerminalTabBarProps {
  readonly sessions: readonly TerminalSessionView[];
  readonly activeId?: string;
  readonly splitSessionId?: string;
  readonly focusedId?: string;
  readonly unreadIds: Readonly<Record<string, boolean>>;
  readonly remoteReadOnly: boolean;
  readonly searchOpen: boolean;
  readonly renamingId: string | null;
  readonly renameDraft: string;
  readonly renameComposingRef: MutableRefObject<boolean>;
  readonly folderOptions: readonly TerminalFolderOption[];
  readonly folderMenuOpen: boolean;
  readonly onFolderMenuOpenChange: (open: boolean) => void;
  readonly onRenameDraftChange: (value: string) => void;
  readonly onCommitRename: () => void;
  readonly onCancelRename: () => void;
  readonly onStartRename: (session: TerminalSessionView) => void;
  readonly onSelectTerminal: (id: string) => void;
  readonly onCreateNew: (cwd?: string) => void;
  readonly onToggleSearch: () => void;
  readonly onToggleSplit: (targetId?: string) => void;
  readonly onRequestCloseSession: (session: TerminalSessionView) => void;
  readonly onRequestCloseOthers: (keepId: string) => void;
  readonly onRequestCloseAll: () => void;
}

export function TerminalTabBar({
  sessions,
  activeId,
  splitSessionId,
  focusedId,
  unreadIds,
  remoteReadOnly,
  searchOpen,
  renamingId,
  renameDraft,
  renameComposingRef,
  folderOptions,
  folderMenuOpen,
  onFolderMenuOpenChange,
  onRenameDraftChange,
  onCommitRename,
  onCancelRename,
  onStartRename,
  onSelectTerminal,
  onCreateNew,
  onToggleSearch,
  onToggleSplit,
  onRequestCloseSession,
  onRequestCloseOthers,
  onRequestCloseAll,
}: TerminalTabBarProps) {
  const t = useT();

  return (
    <div className="flex shrink-0 items-center justify-between gap-1 border-b border-sidebar-border bg-sidebar px-2 py-1">
      <div className="tabs flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden">
        {sessions.map((session) => {
          const isActive = session.id === activeId;
          const isSecondary = session.id === splitSessionId;
          const unread = Boolean(unreadIds[session.id]);
          const isRenaming = renamingId === session.id;
          const tooltip = buildTerminalTooltip(session, unread, {
            busy: t('wb.terminal.statusBusy'),
            unread: t('wb.terminal.statusUnread'),
            idle: t('wb.terminal.statusIdle'),
            exited: (code) => t('wb.terminal.statusExited', code),
          });

          return (
            <ContextMenu key={session.id}>
              <ContextMenuTrigger asChild>
                <div
                  title={tooltip}
                  data-testid={`terminal-tab-${session.id}`}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      onRequestCloseSession(session);
                    }
                  }}
                  className={cn(
                    'group flex shrink-0 items-center gap-1 rounded-chip px-2 py-0.5 text-caption transition-colors',
                    isActive || isSecondary
                      ? 'bg-surface font-medium text-ink shadow-hairline dark:bg-field'
                      : 'cursor-pointer text-ink-3 hover:bg-hover hover:text-ink',
                    isSecondary && 'ring-1 ring-inset ring-accent/35',
                  )}
                >
                  {isRenaming ? (
                    <input
                      type="text"
                      autoFocus
                      value={renameDraft}
                      placeholder={t('wb.terminal.renamePlaceholder')}
                      data-testid={`terminal-rename-input-${session.id}`}
                      onChange={(e) => onRenameDraftChange(e.target.value)}
                      onCompositionStart={() => {
                        renameComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        renameComposingRef.current = false;
                      }}
                      onBlur={onCommitRename}
                      onKeyDown={(e) => {
                        if (renameComposingRef.current || e.nativeEvent.isComposing) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          onCommitRename();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          onCancelRename();
                        }
                      }}
                      className="w-28 rounded bg-field px-1 py-0 text-caption text-ink outline-none ring-1 ring-accent"
                    />
                  ) : (
                    <button
                      type="button"
                      className="flex items-center gap-1.5"
                      onClick={() => onSelectTerminal(session.id)}
                      onDoubleClick={() => onStartRename(session)}
                    >
                      <span
                        className={cn(
                          'size-1.5 rounded-full',
                          !session.running
                            ? session.exitCode
                              ? 'bg-err'
                              : 'bg-ink-4'
                            : session.busy
                              ? 'animate-pulse bg-green'
                              : unread
                                ? 'bg-accent'
                                : 'bg-green',
                        )}
                      />
                      <span className="max-w-28 truncate">{session.title}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={t('wb.terminal.close')}
                    className="inline-flex size-4 items-center justify-center rounded text-ink-3 opacity-60 hover:bg-hover-2 hover:text-ink hover:opacity-100"
                    onClick={() => onRequestCloseSession(session)}
                  >
                    <CloseIcon className="size-2.5" />
                  </button>
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent className="w-48">
                <ContextMenuItem disabled={remoteReadOnly} onSelect={() => onStartRename(session)}>
                  <PencilIcon className="size-3.5" />
                  <span>{t('wb.terminal.rename')}</span>
                </ContextMenuItem>
                {sessions.length > 1 && session.id !== activeId ? (
                  <ContextMenuItem onSelect={() => onToggleSplit(session.id)}>
                    <SplitHorizontalIcon className="size-3.5" />
                    <span>{isSecondary ? t('wb.terminal.unsplit') : t('wb.terminal.split')}</span>
                  </ContextMenuItem>
                ) : null}
                <ContextMenuSeparator />
                <ContextMenuItem
                  disabled={remoteReadOnly}
                  onSelect={() => postToHost({ type: 'terminalRestart', payload: { id: session.id } })}
                >
                  <RefreshIcon className="size-3.5" />
                  <span>{t('wb.terminal.restart')}</span>
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => postToHost({ type: 'terminalClear', payload: { id: session.id } })}>
                  <TrashIcon className="size-3.5" />
                  <span>{t('wb.terminal.clear')}</span>
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => onRequestCloseSession(session)}>
                  <CloseIcon className="size-3.5" />
                  <span>{t('wb.terminal.close')}</span>
                </ContextMenuItem>
                {sessions.length > 1 ? (
                  <>
                    <ContextMenuItem onSelect={() => onRequestCloseOthers(session.id)}>
                      <span>{t('wb.terminal.closeOthers')}</span>
                    </ContextMenuItem>
                    <ContextMenuItem variant="destructive" onSelect={onRequestCloseAll}>
                      <span>{t('wb.terminal.closeAll')}</span>
                    </ContextMenuItem>
                  </>
                ) : null}
              </ContextMenuContent>
            </ContextMenu>
          );
        })}
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={remoteReadOnly}
          aria-label={t('wb.terminal.new')}
          title={t('wb.terminal.new')}
          data-testid="terminal-new-btn"
          onClick={() => onCreateNew()}
        >
          <PlusIcon className="size-3.5" />
        </Button>
        {!remoteReadOnly && folderOptions.length > 1 ? (
          <Popover open={folderMenuOpen} onOpenChange={onFolderMenuOpenChange}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('wb.terminal.chooseFolder')}
                title={t('wb.terminal.chooseFolder')}
                data-testid="terminal-folder-picker-btn"
              >
                <ChevronDownIcon className="size-3" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-60 p-1.5">
              <div className="flex flex-col gap-0.5">
                {folderOptions.map((item) => (
                  <Button
                    key={item.path}
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="w-full justify-between gap-2 font-normal"
                    onClick={() => onCreateNew(item.path)}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <FolderIcon className="size-3.5 shrink-0 text-ink-3" />
                      <span className="truncate">{item.name}</span>
                    </span>
                    {item.current ? (
                      <span className="shrink-0 text-micro text-ink-3">{t('wb.terminal.currentFolder')}</span>
                    ) : null}
                  </Button>
                ))}
              </div>
            </PopoverContent>
          </Popover>
        ) : null}
        {focusedId ? (
          <>
            <Button
              type="button"
              variant={searchOpen ? 'secondary' : 'ghost'}
              size="icon-xs"
              aria-label={t('wb.terminal.search')}
              title={t('wb.terminal.search')}
              data-testid="terminal-search-toggle"
              onClick={onToggleSearch}
            >
              <SearchIcon className="size-3.5" />
            </Button>
            {sessions.length > 1 ? (
              <Button
                type="button"
                variant={splitSessionId ? 'secondary' : 'ghost'}
                size="icon-xs"
                aria-label={splitSessionId ? t('wb.terminal.unsplit') : t('wb.terminal.split')}
                title={splitSessionId ? t('wb.terminal.unsplit') : t('wb.terminal.split')}
                data-testid="terminal-split-toggle"
                onClick={() => onToggleSplit()}
              >
                <SplitHorizontalIcon className="size-3.5" />
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={remoteReadOnly}
              aria-label={t('wb.terminal.restart')}
              title={t('wb.terminal.restart')}
              onClick={() => postToHost({ type: 'terminalRestart', payload: { id: focusedId } })}
            >
              <RefreshIcon className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('wb.terminal.clear')}
              title={t('wb.terminal.clear')}
              onClick={() => postToHost({ type: 'terminalClear', payload: { id: focusedId } })}
            >
              <TrashIcon className="size-3.5" />
            </Button>
          </>
        ) : null}
      </div>
    </div>
  );
}
