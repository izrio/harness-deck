import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import {
  closeAllFileTabs,
  closeFileTab,
  closeOtherFileTabs,
  pinFileTab,
  selectFileTab,
  type OpenFileTab,
} from '../../../store.ts';
import { AtSignIcon, CloseIcon, CopyIcon, FolderTreeIcon } from '../../icons.tsx';
import { FileTypeIcon } from '../../materialFileIcons.tsx';
import { entryParentDir, normalizeRelPath } from './filesHelpers.tsx';

export interface OpenFilesTabBarProps {
  readonly openFileTabs: readonly OpenFileTab[];
  readonly activeFileTab: OpenFileTab | undefined;
  readonly railVisible: boolean;
  readonly wide: boolean;
  readonly duplicateTabTitles: ReadonlySet<string>;
  readonly reviewCountByPath: ReadonlyMap<string, number>;
  readonly onToggleRail: () => void;
  readonly onCloseDrawer: () => void;
  readonly onMentionInChat: (path: string) => void;
  readonly onCopyRelativePath: (path: string) => void;
}

export function OpenFilesTabBar({
  openFileTabs,
  activeFileTab,
  railVisible,
  wide,
  duplicateTabTitles,
  reviewCountByPath,
  onToggleRail,
  onCloseDrawer,
  onMentionInChat,
  onCopyRelativePath,
}: OpenFilesTabBarProps) {
  const t = useT();

  return (
    <div
      className="flex shrink-0 items-center gap-1 border-b border-sidebar-border bg-sidebar px-2 py-1"
      data-testid="file-viewer-tabbar"
    >
      <Button
        type="button"
        variant={railVisible ? 'secondary' : 'ghost'}
        size="icon-xs"
        data-testid="files-toggle-rail"
        aria-label={railVisible ? t('wb.rightPanel.filesHideRail') : t('wb.rightPanel.filesShowRail')}
        title={railVisible ? t('wb.rightPanel.filesHideRail') : t('wb.rightPanel.filesShowRail')}
        onClick={onToggleRail}
        className="shrink-0 text-ink-2 hover:text-ink"
      >
        <FolderTreeIcon className="size-3.5" />
      </Button>
      <div className="h-3.5 w-px shrink-0 bg-sidebar-border" />
      <div className="tabs flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden">
        {openFileTabs.map((tab) => {
          const isTabActive = tab.key === activeFileTab?.key;
          const tabNormPath = normalizeRelPath(tab.data.path);
          const tabDirty =
            tab.data.kind === 'file' &&
            Boolean(tab.data.editable) &&
            tab.draft !== undefined &&
            tab.draft !== (tab.saved ?? tab.data.after ?? '');
          const tabReviews = reviewCountByPath.get(tabNormPath) ?? 0;
          const parentDir = duplicateTabTitles.has(tab.data.title)
            ? entryParentDir(tabNormPath).split('/').at(-1)
            : undefined;

          return (
            <ContextMenu key={tab.key}>
              <ContextMenuTrigger asChild>
                <div
                  data-testid={`file-viewer-tab-${tabNormPath}`}
                  data-preview={tab.pinned ? undefined : 'true'}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      closeFileTab(tab.key);
                    }
                  }}
                  className={cn(
                    'group flex shrink-0 items-center gap-1 rounded-chip px-2 py-0.5 text-caption transition-colors',
                    isTabActive
                      ? 'bg-surface font-medium text-ink shadow-hairline dark:bg-field'
                      : 'cursor-pointer text-ink-3 hover:bg-hover hover:text-ink',
                  )}
                >
                  <button
                    type="button"
                    title={tabNormPath}
                    onClick={() => {
                      selectFileTab(tab.key);
                      if (!wide) onCloseDrawer();
                    }}
                    onDoubleClick={() => pinFileTab(tab.key)}
                    className="flex items-center gap-1.5"
                  >
                    <FileTypeIcon path={tabNormPath} className="size-3.5 shrink-0" />
                    <span className={cn('max-w-36 truncate', !tab.pinned && 'italic')}>{tab.data.title}</span>
                    {parentDir ? (
                      <span className="max-w-20 truncate font-mono text-micro text-ink-3">{parentDir}</span>
                    ) : null}
                    {tabDirty ? (
                      <span aria-label={t('diff.modal.unsaved')} className="size-1.5 shrink-0 rounded-full bg-orange" />
                    ) : null}
                    {tabReviews > 0 ? (
                      <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-accent-tint px-1 text-micro font-medium text-accent-ink tabular-nums">
                        {tabReviews}
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    data-testid={`file-viewer-close-${tabNormPath}`}
                    aria-label={t('diff.modal.tabClose')}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeFileTab(tab.key);
                    }}
                    className="inline-flex size-4 items-center justify-center rounded text-ink-3 opacity-60 hover:bg-hover-2 hover:text-ink hover:opacity-100"
                  >
                    <CloseIcon className="size-2.5" />
                  </button>
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent className="w-48">
                {!tab.pinned ? (
                  <ContextMenuItem onSelect={() => pinFileTab(tab.key)}>
                    <span>{t('diff.modal.tabPin')}</span>
                  </ContextMenuItem>
                ) : null}
                <ContextMenuItem onSelect={() => onMentionInChat(tabNormPath)}>
                  <AtSignIcon className="size-3.5" />
                  <span>{t('wb.rightPanel.filesMentionChat')}</span>
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => onCopyRelativePath(tabNormPath)}>
                  <CopyIcon className="size-3.5" />
                  <span>{t('wb.rightPanel.filesCopyPath')}</span>
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => closeFileTab(tab.key)}>
                  <span>{t('diff.modal.tabClose')}</span>
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => closeOtherFileTabs(tab.key)}>
                  <span>{t('diff.modal.tabCloseOthers')}</span>
                </ContextMenuItem>
                <ContextMenuItem onSelect={closeAllFileTabs}>
                  <span>{t('diff.modal.tabCloseAll')}</span>
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          );
        })}
      </div>
    </div>
  );
}
