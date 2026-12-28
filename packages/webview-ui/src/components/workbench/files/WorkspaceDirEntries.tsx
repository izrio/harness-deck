import type { SourceControlFileView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { cn } from '../../../lib/utils.ts';
import type { PanelDirState } from '../../../store.ts';
import { ChevronDownIcon, ChevronRightIcon, TrashIcon } from '../../icons.tsx';
import { FileTypeIcon } from '../../materialFileIcons.tsx';
import {
  entryBaseName,
  entryParentDir,
  normalizeRelPath,
  STATUS_BADGE_MAP,
  type InlineEditState,
} from './filesHelpers.tsx';
import { InlineNameRow } from './InlineNameRow.tsx';
import { LocalEntryContextMenu } from './LocalEntryContextMenu.tsx';

export interface WorkspaceDirEntriesProps {
  readonly dirPath: string;
  readonly depth: number;
  readonly dirs: Readonly<Record<string, PanelDirState>>;
  readonly expandedDirs: Readonly<Record<string, boolean>>;
  readonly activePreviewPath?: string;
  readonly statusByPath: ReadonlyMap<string, SourceControlFileView['status']>;
  readonly dirtyDirSet: ReadonlySet<string>;
  readonly reviewCountByPath: ReadonlyMap<string, number>;
  readonly inlineEdit: InlineEditState | null;
  readonly readOnly: boolean;
  readonly deleteLabel: string;
  readonly loadingLabel: string;
  readonly emptyDirLabel: string;
  readonly truncatedLabel: (count: number) => string;
  readonly newFilePlaceholder: string;
  readonly newFolderPlaceholder: string;
  readonly invalidNameLabel: string;
  readonly onToggleDir: (path: string) => void;
  readonly onPreviewFile: (path: string, pin?: boolean) => void;
  readonly onOpenInEditor: (path: string) => void;
  readonly onShowDiff: (path: string) => void;
  readonly onOpenInTerminal: (dirPath: string) => void;
  readonly onMention: (path: string) => void;
  readonly onCopyPath: (path: string) => void;
  readonly onStartCreate: (kind: 'create-file' | 'create-folder', dirPath: string) => void;
  readonly onStartRename: (path: string, entryKind: 'file' | 'directory') => void;
  readonly onCommitInline: (value: string) => void;
  readonly onCancelInline: () => void;
  readonly onRequestDelete: (target: {
    readonly path: string;
    readonly name: string;
    readonly kind: 'file' | 'directory';
  }) => void;
}

export function WorkspaceDirEntries({
  dirPath,
  depth,
  dirs,
  expandedDirs,
  activePreviewPath,
  statusByPath,
  dirtyDirSet,
  reviewCountByPath,
  inlineEdit,
  readOnly,
  deleteLabel,
  loadingLabel,
  emptyDirLabel,
  truncatedLabel,
  newFilePlaceholder,
  newFolderPlaceholder,
  invalidNameLabel,
  onToggleDir,
  onPreviewFile,
  onOpenInEditor,
  onShowDiff,
  onOpenInTerminal,
  onMention,
  onCopyPath,
  onStartCreate,
  onStartRename,
  onCommitInline,
  onCancelInline,
  onRequestDelete,
}: WorkspaceDirEntriesProps) {
  const dirState = dirs[dirPath];
  const entries = dirState?.items ?? [];

  return (
    <>
      {entries.map((entry) => {
        const normalized = normalizeRelPath(entry.path);
        const name = entryBaseName(normalized);
        const isRenamingThis = inlineEdit?.kind === 'rename' && inlineEdit.path === normalized;

        if (isRenamingThis) {
          return (
            <InlineNameRow
              key={`rename:${normalized}`}
              depth={depth}
              kind={entry.kind}
              initialValue={name}
              placeholder={name}
              invalidLabel={invalidNameLabel}
              onCommit={onCommitInline}
              onCancel={onCancelInline}
            />
          );
        }

        if (entry.kind === 'directory') {
          const expanded = Boolean(expandedDirs[normalized]);
          const childState = dirs[normalized];
          const childLoading = !childState || (childState.loading && !childState.loaded && childState.items.length === 0);
          const hasDirtyChildren = dirtyDirSet.has(normalized);
          const showInlineChildCreate =
            inlineEdit &&
            (inlineEdit.kind === 'create-file' || inlineEdit.kind === 'create-folder') &&
            inlineEdit.dirPath === normalized;

          return (
            <div key={`dir:${normalized}`} className="flex flex-col">
              <LocalEntryContextMenu
                path={normalized}
                name={name}
                kind="directory"
                readOnly={readOnly}
                hasGitChanges={false}
                onOpen={() => onToggleDir(normalized)}
                onOpenInEditor={() => onOpenInEditor(normalized)}
                onShowDiff={() => undefined}
                onNewFile={() => onStartCreate('create-file', normalized)}
                onNewFolder={() => onStartCreate('create-folder', normalized)}
                onOpenInTerminal={() => onOpenInTerminal(normalized)}
                onMention={() => onMention(normalized)}
                onCopyPath={() => onCopyPath(normalized)}
                onRename={() => onStartRename(normalized, 'directory')}
                onDelete={() => onRequestDelete({ path: normalized, name, kind: 'directory' })}
              >
                <div
                  className={cn(
                    'group flex w-full items-center rounded-control pr-1 transition-colors duration-100 hover:bg-hover',
                    entry.ignored && 'opacity-60',
                  )}
                >
                  <button
                    type="button"
                    title={normalized}
                    data-testid={`right-panel-dir-${normalized}`}
                    aria-expanded={expanded}
                    style={{ paddingLeft: `${8 + depth * 14}px` }}
                    className="flex min-w-0 flex-1 items-center gap-1.5 py-1 pr-1 text-left text-body-sm text-ink-2 hover:text-ink"
                    onClick={() => onToggleDir(normalized)}
                    onKeyDown={(e) => {
                      if (e.key === 'F2' && !readOnly) {
                        e.preventDefault();
                        onStartRename(normalized, 'directory');
                      }
                    }}
                  >
                    {expanded ? (
                      <ChevronDownIcon className="size-3 shrink-0 text-ink-3" />
                    ) : (
                      <ChevronRightIcon className="size-3 shrink-0 text-ink-3" />
                    )}
                    <FileTypeIcon path={normalized} folder open={expanded} className="size-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{name}</span>
                    {hasDirtyChildren ? (
                      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-orange/80" />
                    ) : null}
                  </button>
                  {!readOnly ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={deleteLabel}
                      title={deleteLabel}
                      data-testid={`right-panel-delete-${normalized}`}
                      onClick={() => onRequestDelete({ path: normalized, name, kind: 'directory' })}
                      className="shrink-0 text-ink-3 opacity-0 transition-opacity hover:bg-red-tint hover:text-err group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                    >
                      <TrashIcon className="size-3" />
                    </Button>
                  ) : null}
                </div>
              </LocalEntryContextMenu>
              {expanded ? (
                <>
                  {showInlineChildCreate ? (
                    <InlineNameRow
                      depth={depth + 1}
                      kind={inlineEdit.kind === 'create-folder' ? 'directory' : 'file'}
                      initialValue=""
                      placeholder={inlineEdit.kind === 'create-folder' ? newFolderPlaceholder : newFilePlaceholder}
                      invalidLabel={invalidNameLabel}
                      onCommit={onCommitInline}
                      onCancel={onCancelInline}
                    />
                  ) : null}
                  {childLoading ? (
                    <div
                      style={{ paddingLeft: `${24 + (depth + 1) * 14}px` }}
                      className="py-1 pr-2 text-caption text-ink-3"
                    >
                      {loadingLabel}
                    </div>
                  ) : childState.error && childState.items.length === 0 ? (
                    <div
                      style={{ paddingLeft: `${24 + (depth + 1) * 14}px` }}
                      className="py-1 pr-2 text-caption text-err"
                    >
                      {childState.error}
                    </div>
                  ) : childState.items.length === 0 && !showInlineChildCreate ? (
                    <div
                      data-testid={`right-panel-dir-empty-${normalized}`}
                      style={{ paddingLeft: `${24 + (depth + 1) * 14}px` }}
                      className="py-1 pr-2 text-caption text-ink-3"
                    >
                      {emptyDirLabel}
                    </div>
                  ) : (
                    <WorkspaceDirEntries
                      dirPath={normalized}
                      depth={depth + 1}
                      dirs={dirs}
                      expandedDirs={expandedDirs}
                      activePreviewPath={activePreviewPath}
                      statusByPath={statusByPath}
                      dirtyDirSet={dirtyDirSet}
                      reviewCountByPath={reviewCountByPath}
                      inlineEdit={inlineEdit}
                      readOnly={readOnly}
                      deleteLabel={deleteLabel}
                      loadingLabel={loadingLabel}
                      emptyDirLabel={emptyDirLabel}
                      truncatedLabel={truncatedLabel}
                      newFilePlaceholder={newFilePlaceholder}
                      newFolderPlaceholder={newFolderPlaceholder}
                      invalidNameLabel={invalidNameLabel}
                      onToggleDir={onToggleDir}
                      onPreviewFile={onPreviewFile}
                      onOpenInEditor={onOpenInEditor}
                      onShowDiff={onShowDiff}
                      onOpenInTerminal={onOpenInTerminal}
                      onMention={onMention}
                      onCopyPath={onCopyPath}
                      onStartCreate={onStartCreate}
                      onStartRename={onStartRename}
                      onCommitInline={onCommitInline}
                      onCancelInline={onCancelInline}
                      onRequestDelete={onRequestDelete}
                    />
                  )}
                </>
              ) : null}
            </div>
          );
        }

        const status = statusByPath.get(normalized);
        const badge = status ? STATUS_BADGE_MAP[status] : undefined;
        const reviewCount = reviewCountByPath.get(normalized) ?? 0;
        const isSelected = activePreviewPath === normalized;
        return (
          <LocalEntryContextMenu
            key={`file:${normalized}`}
            path={normalized}
            name={name}
            kind="file"
            readOnly={readOnly}
            hasGitChanges={Boolean(status)}
            onOpen={() => onPreviewFile(normalized, false)}
            onOpenInEditor={() => onOpenInEditor(normalized)}
            onShowDiff={() => onShowDiff(normalized)}
            onNewFile={() => onStartCreate('create-file', entryParentDir(normalized))}
            onNewFolder={() => onStartCreate('create-folder', entryParentDir(normalized))}
            onOpenInTerminal={() => onOpenInTerminal(entryParentDir(normalized))}
            onMention={() => onMention(normalized)}
            onCopyPath={() => onCopyPath(normalized)}
            onRename={() => onStartRename(normalized, 'file')}
            onDelete={() => onRequestDelete({ path: normalized, name, kind: 'file' })}
          >
            <div
              className={cn(
                'group flex w-full items-center rounded-control pr-1 transition-colors duration-100 hover:bg-hover',
                isSelected && 'bg-hover font-medium',
                entry.ignored && 'opacity-60',
              )}
            >
              <button
                type="button"
                title={normalized}
                data-testid={`right-panel-file-${normalized}`}
                style={{ paddingLeft: `${24 + depth * 14}px` }}
                className="flex min-w-0 flex-1 items-center gap-1.5 py-1 pr-1 text-left text-body-sm text-ink"
                onClick={() => onPreviewFile(normalized, false)}
                onDoubleClick={() => onPreviewFile(normalized, true)}
                onKeyDown={(e) => {
                  if (e.key === 'F2' && !readOnly) {
                    e.preventDefault();
                    onStartRename(normalized, 'file');
                  }
                }}
              >
                <FileTypeIcon path={normalized} className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{name}</span>
                {reviewCount > 0 ? (
                  <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-accent-tint px-1 text-micro font-medium text-accent-ink tabular-nums">
                    {reviewCount}
                  </span>
                ) : null}
                {badge ? (
                  <span className={cn('shrink-0 font-mono text-caption font-semibold', badge.cls)}>{badge.letter}</span>
                ) : null}
              </button>
              {!readOnly ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={deleteLabel}
                  title={deleteLabel}
                  data-testid={`right-panel-delete-${normalized}`}
                  onClick={() => onRequestDelete({ path: normalized, name, kind: 'file' })}
                  className="shrink-0 text-ink-3 opacity-0 transition-opacity hover:bg-red-tint hover:text-err group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                >
                  <TrashIcon className="size-3" />
                </Button>
              ) : null}
            </div>
          </LocalEntryContextMenu>
        );
      })}
      {dirState?.truncated ? (
        <div
          data-testid="right-panel-files-truncated"
          style={{ paddingLeft: `${24 + depth * 14}px` }}
          className="py-1 pr-2 text-caption text-ink-3"
        >
          {truncatedLabel(entries.length)}
        </div>
      ) : null}
    </>
  );
}
