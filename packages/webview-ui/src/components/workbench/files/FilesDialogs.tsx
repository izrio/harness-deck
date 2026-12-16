import type { FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useT } from '../../../i18n.ts';
import type { PendingDeleteTarget } from './filesHelpers.tsx';

export interface FilesDialogsProps {
  readonly mkdirOpen: boolean;
  readonly mkdirName: string;
  readonly pendingDelete: PendingDeleteTarget | null;
  readonly onMkdirOpenChange: (open: boolean) => void;
  readonly onMkdirNameChange: (name: string) => void;
  readonly onCreateFolder: (event: FormEvent) => void;
  readonly onCloseDelete: () => void;
  readonly onConfirmDelete: () => void;
}

export function FilesDialogs({
  mkdirOpen,
  mkdirName,
  pendingDelete,
  onMkdirOpenChange,
  onMkdirNameChange,
  onCreateFolder,
  onCloseDelete,
  onConfirmDelete,
}: FilesDialogsProps) {
  const t = useT();

  return (
    <>
      {/* 新建文件夹弹窗 */}
      <Dialog open={mkdirOpen} onOpenChange={onMkdirOpenChange}>
        <DialogContent className="sm:max-w-[360px]" data-testid="right-panel-mkdir-dialog">
          <form onSubmit={onCreateFolder} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle className="text-heading-sm">{t('wb.rightPanel.filesNewFolderTitle')}</DialogTitle>
              <DialogDescription className="sr-only">{t('wb.rightPanel.filesNewFolderTitle')}</DialogDescription>
            </DialogHeader>
            <Input
              size="sm"
              autoFocus
              data-testid="right-panel-mkdir-input"
              value={mkdirName}
              onChange={(e) => onMkdirNameChange(e.target.value)}
              placeholder={t('wb.rightPanel.filesNewFolderPlaceholder')}
            />
            <DialogFooter className="gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => onMkdirOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" size="sm" disabled={!mkdirName.trim()} data-testid="right-panel-mkdir-confirm">
                {t('storage.dialog.saveBtn')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* 删除二次确认弹窗 */}
      <Dialog open={pendingDelete !== null} onOpenChange={(next) => !next && onCloseDelete()}>
        <DialogContent className="sm:max-w-[380px]" data-testid="right-panel-delete-dialog">
          <DialogHeader>
            <DialogTitle className="text-heading-sm">{t('wb.rightPanel.filesDeleteTitle')}</DialogTitle>
            <DialogDescription className="text-body-sm leading-relaxed">
              {t(
                'wb.rightPanel.filesDeleteDesc',
                pendingDelete?.source === 'local' ? pendingDelete.name : (pendingDelete?.entry.name ?? ''),
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={onCloseDelete}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="right-panel-delete-confirm"
              onClick={onConfirmDelete}
            >
              {t('wb.rightPanel.filesDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
