import type { ReactNode } from 'react';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { useT } from '../../../i18n.ts';
import {
  AtSignIcon,
  CopyIcon,
  ExternalLinkIcon,
  EyeIcon,
  FilePlusIcon,
  FolderPlusIcon,
  GitCompareIcon,
  PencilIcon,
  TerminalIcon,
  TrashIcon,
} from '../../icons.tsx';

export interface LocalEntryContextMenuProps {
  readonly path: string;
  readonly name: string;
  readonly kind: 'file' | 'directory';
  readonly readOnly: boolean;
  readonly hasGitChanges: boolean;
  readonly onOpen: () => void;
  readonly onOpenInEditor: () => void;
  readonly onShowDiff: () => void;
  readonly onNewFile: () => void;
  readonly onNewFolder: () => void;
  readonly onOpenInTerminal: () => void;
  readonly onMention: () => void;
  readonly onCopyPath: () => void;
  readonly onRename: () => void;
  readonly onDelete: () => void;
  readonly children: ReactNode;
}

export function LocalEntryContextMenu({
  path,
  kind,
  readOnly,
  hasGitChanges,
  onOpen,
  onOpenInEditor,
  onShowDiff,
  onNewFile,
  onNewFolder,
  onOpenInTerminal,
  onMention,
  onCopyPath,
  onRename,
  onDelete,
  children,
}: LocalEntryContextMenuProps) {
  const t = useT();
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-52" data-testid={`right-panel-context-${path}`}>
        {kind === 'file' ? (
          <>
            <ContextMenuItem onSelect={onOpen}>
              <EyeIcon className="size-3.5" />
              <span>{t('diff.modal.preview')}</span>
            </ContextMenuItem>
            <ContextMenuItem onSelect={onOpenInEditor}>
              <ExternalLinkIcon className="size-3.5" />
              <span>{t('wb.rightPanel.filesOpenInEditor')}</span>
            </ContextMenuItem>
            {hasGitChanges ? (
              <ContextMenuItem onSelect={onShowDiff}>
                <GitCompareIcon className="size-3.5 text-orange" />
                <span>{t('wb.rightPanel.filesShowChanges')}</span>
              </ContextMenuItem>
            ) : null}
            <ContextMenuSeparator />
          </>
        ) : (
          <>
            {!readOnly ? (
              <>
                <ContextMenuItem onSelect={onNewFile}>
                  <FilePlusIcon className="size-3.5" />
                  <span>{t('wb.rightPanel.filesNewFile')}</span>
                </ContextMenuItem>
                <ContextMenuItem onSelect={onNewFolder}>
                  <FolderPlusIcon className="size-3.5" />
                  <span>{t('wb.rightPanel.filesNewFolder')}</span>
                </ContextMenuItem>
                <ContextMenuItem onSelect={onOpenInTerminal}>
                  <TerminalIcon className="size-3.5" />
                  <span>{t('wb.rightPanel.filesOpenInTerminal')}</span>
                </ContextMenuItem>
              </>
            ) : null}
            <ContextMenuSeparator />
          </>
        )}
        <ContextMenuItem onSelect={onMention}>
          <AtSignIcon className="size-3.5" />
          <span>{t('wb.rightPanel.filesMentionChat')}</span>
        </ContextMenuItem>
        <ContextMenuItem onSelect={onCopyPath}>
          <CopyIcon className="size-3.5" />
          <span>{t('wb.rightPanel.filesCopyPath')}</span>
        </ContextMenuItem>
        {!readOnly ? (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={onRename}>
              <PencilIcon className="size-3.5" />
              <span>{t('wb.rightPanel.filesRename')}</span>
            </ContextMenuItem>
            <ContextMenuItem variant="destructive" onSelect={onDelete}>
              <TrashIcon className="size-3.5" />
              <span>{t('wb.rightPanel.filesDelete')}</span>
            </ContextMenuItem>
          </>
        ) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}
