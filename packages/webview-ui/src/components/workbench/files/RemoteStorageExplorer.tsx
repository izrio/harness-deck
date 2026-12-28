import type { RemoteFileEntry } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { DownloadIcon, TrashIcon } from '../../icons.tsx';
import { FileTypeIcon } from '../../materialFileIcons.tsx';
import { formatFileSize, normalizeRelPath, type PendingDeleteTarget } from './filesHelpers.tsx';

export interface RemoteStorageExplorerProps {
  readonly storageId: string;
  readonly items: readonly RemoteFileEntry[];
  readonly loading: boolean;
  readonly error?: string;
  readonly trimmedQuery: string;
  readonly activePreviewPath?: string;
  readonly readOnly: boolean;
  readonly onEnterDir: (path: string) => void;
  readonly onPreviewEntry: (storageId: string, entry: RemoteFileEntry) => void;
  readonly onDownloadEntry: (storageId: string, entry: RemoteFileEntry) => void;
  readonly onRequestDelete: (target: PendingDeleteTarget) => void;
}

export function RemoteStorageExplorer({
  storageId,
  items,
  loading,
  error,
  trimmedQuery,
  activePreviewPath,
  readOnly,
  onEnterDir,
  onPreviewEntry,
  onDownloadEntry,
  onRequestDelete,
}: RemoteStorageExplorerProps) {
  const t = useT();

  if (loading && items.length === 0) {
    return <div className="px-2 py-6 text-center text-body-sm text-ink-3">{t('wb.rightPanel.filesLoading')}</div>;
  }
  if (error) {
    return (
      <div className="px-3 py-6 text-center text-body-sm text-err" data-testid="right-panel-remote-error">
        {error}
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <div className="px-2 py-6 text-center text-body-sm text-ink-3" data-testid="right-panel-remote-empty">
        {trimmedQuery ? t('wb.rightPanel.filesNoMatch') : t('wb.rightPanel.filesRemoteEmpty')}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-0.5" data-testid="right-panel-remote-list">
      {items.map((entry) => {
        const isSelected = entry.kind === 'file' && activePreviewPath === normalizeRelPath(entry.path);
        const sizeLabel = entry.kind === 'file' ? formatFileSize(entry.size) : '';
        return (
          <div
            key={`${entry.kind}:${entry.id}`}
            className={cn(
              'group flex w-full items-center gap-1 rounded-control pr-1 transition-colors duration-100 hover:bg-hover',
              isSelected && 'bg-hover font-medium',
            )}
          >
            <button
              type="button"
              title={entry.path}
              data-testid={`right-panel-remote-item-${entry.name}`}
              onClick={() => {
                if (entry.kind === 'directory') {
                  onEnterDir(entry.path);
                } else {
                  onPreviewEntry(storageId, entry);
                }
              }}
              className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2 text-left"
            >
              <FileTypeIcon path={entry.name} folder={entry.kind === 'directory'} className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate text-body-sm text-ink">{entry.name}</span>
              {sizeLabel ? (
                <span className="shrink-0 font-mono text-micro tabular-nums text-ink-3 group-hover:hidden">
                  {sizeLabel}
                </span>
              ) : null}
            </button>

            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
              {entry.kind === 'file' ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid={`right-panel-remote-download-${entry.name}`}
                  aria-label={t('wb.rightPanel.filesDownload')}
                  title={t('wb.rightPanel.filesDownload')}
                  onClick={() => onDownloadEntry(storageId, entry)}
                  className="text-ink-3 hover:text-ink"
                >
                  <DownloadIcon className="size-3" />
                </Button>
              ) : null}
              {!readOnly ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid={`right-panel-remote-delete-${entry.name}`}
                  aria-label={t('wb.rightPanel.filesDelete')}
                  title={t('wb.rightPanel.filesDelete')}
                  onClick={() => onRequestDelete({ source: 'remote', storageId, entry })}
                  className="text-ink-3 hover:bg-red-tint hover:text-err"
                >
                  <TrashIcon className="size-3" />
                </Button>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
