import type {
  FileCandidate,
  SourceControlFileView,
  WorkspaceContentMatch,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import type { PanelDirState } from '../../../store.ts';
import { TrashIcon } from '../../icons.tsx';
import { FileTypeIcon } from '../../materialFileIcons.tsx';
import {
  entryBaseName,
  entryParentDir,
  normalizeRelPath,
  renderHighlightedText,
  STATUS_BADGE_MAP,
  type InlineEditState,
  type PendingDeleteTarget,
} from './filesHelpers.tsx';
import { InlineNameRow } from './InlineNameRow.tsx';
import { LocalEntryContextMenu } from './LocalEntryContextMenu.tsx';
import { WorkspaceDirEntries } from './WorkspaceDirEntries.tsx';

export interface LocalWorkspaceExplorerProps {
  readonly trimmedQuery: string;
  readonly searchMode: 'file' | 'content';
  readonly scope: 'all' | 'turn';
  readonly turnTouchedPaths: readonly string[];
  readonly dirs: Readonly<Record<string, PanelDirState>>;
  readonly expandedDirs: Readonly<Record<string, boolean>>;
  readonly searchState: {
    readonly items: readonly FileCandidate[];
    readonly loading: boolean;
    readonly truncated?: boolean;
    readonly error?: string;
  };
  readonly contentSearchState: {
    readonly matches: readonly WorkspaceContentMatch[];
    readonly loading: boolean;
    readonly truncated?: boolean;
    readonly error?: string;
  };
  readonly groupedContentMatches: readonly (readonly [string, readonly WorkspaceContentMatch[]])[];
  readonly activePreviewPath?: string;
  readonly statusByPath: ReadonlyMap<string, SourceControlFileView['status']>;
  readonly dirtyDirSet: ReadonlySet<string>;
  readonly reviewCountByPath: ReadonlyMap<string, number>;
  readonly inlineEdit: InlineEditState | null;
  readonly readOnly: boolean;
  readonly onToggleDir: (path: string) => void;
  readonly onRevealDir: (path: string) => void;
  readonly onPreviewFile: (path: string, startLine?: number, pin?: boolean) => void;
  readonly onOpenInEditor: (path: string, startLine?: number) => void;
  readonly onShowDiff: (path: string) => void;
  readonly onOpenInTerminal: (dirPath: string) => void;
  readonly onMention: (path: string) => void;
  readonly onCopyPath: (path: string) => void;
  readonly onStartCreate: (kind: 'create-file' | 'create-folder', dirPath: string) => void;
  readonly onStartRename: (path: string, entryKind: 'file' | 'directory') => void;
  readonly onCommitInline: (value: string) => void;
  readonly onCancelInline: () => void;
  readonly onRequestDelete: (target: PendingDeleteTarget) => void;
}

export function LocalWorkspaceExplorer({
  trimmedQuery,
  searchMode,
  scope,
  turnTouchedPaths,
  dirs,
  expandedDirs,
  searchState,
  contentSearchState,
  groupedContentMatches,
  activePreviewPath,
  statusByPath,
  dirtyDirSet,
  reviewCountByPath,
  inlineEdit,
  readOnly,
  onToggleDir,
  onRevealDir,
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
}: LocalWorkspaceExplorerProps) {
  const t = useT();
  const rootDirState = dirs[''];

  if (trimmedQuery && searchMode === 'content') {
    if (contentSearchState.loading && contentSearchState.matches.length === 0) {
      return <div className="px-2 py-6 text-center text-body-sm text-ink-3">{t('wb.rightPanel.filesLoading')}</div>;
    }
    if (contentSearchState.error && contentSearchState.matches.length === 0) {
      return <div className="px-3 py-6 text-center text-body-sm text-err">{contentSearchState.error}</div>;
    }
    if (groupedContentMatches.length === 0) {
      return (
        <div className="px-2 py-6 text-center text-body-sm text-ink-3" data-testid="right-panel-content-empty">
          {t('wb.rightPanel.filesContentNoMatch')}
        </div>
      );
    }
    return (
      <div className="flex flex-col gap-2" data-testid="right-panel-content-results">
        {groupedContentMatches.map(([filePath, list]) => {
          const name = entryBaseName(filePath);
          const dir = entryParentDir(filePath);
          return (
            <div key={filePath} className="flex flex-col gap-0.5">
              <button
                type="button"
                title={filePath}
                onClick={() => onPreviewFile(filePath, list[0]?.line)}
                className="flex items-center gap-1.5 rounded-control px-2 py-1 text-left hover:bg-hover"
              >
                <FileTypeIcon path={filePath} className="size-3.5 shrink-0" />
                <span className="truncate text-body-sm font-medium text-ink">{name}</span>
                {dir ? (
                  <span className="min-w-0 flex-1 truncate font-mono text-micro text-ink-3">{dir}</span>
                ) : (
                  <span className="flex-1" />
                )}
                <span className="shrink-0 rounded-full bg-field px-1.5 text-micro text-ink-3 tabular-nums">
                  {list.length}
                </span>
              </button>
              <div className="flex flex-col gap-0.5 pl-4">
                {list.map((m, idx) => (
                  <button
                    key={`${m.line}:${idx}`}
                    type="button"
                    data-testid={`right-panel-content-match-${filePath}:${m.line}`}
                    onClick={() => onPreviewFile(filePath, m.line)}
                    className="flex w-full items-baseline gap-2 rounded-control px-2 py-1 text-left font-mono text-caption text-ink-2 transition-colors hover:bg-hover hover:text-ink"
                  >
                    <span className="w-8 shrink-0 text-right text-micro text-ink-4 tabular-nums">{m.line}</span>
                    <span className="min-w-0 flex-1 truncate">
                      {renderHighlightedText(m.preview.trim(), trimmedQuery)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          );
        })}
        {contentSearchState.truncated ? (
          <div className="px-2 py-1.5 text-center text-caption text-ink-3">
            {t('wb.rightPanel.filesContentTruncated', contentSearchState.matches.length)}
          </div>
        ) : null}
      </div>
    );
  }

  if (trimmedQuery) {
    if (searchState.loading && searchState.items.length === 0) {
      return <div className="px-2 py-6 text-center text-body-sm text-ink-3">{t('wb.rightPanel.filesLoading')}</div>;
    }
    if (searchState.error && searchState.items.length === 0) {
      return <div className="px-3 py-6 text-center text-body-sm text-err">{searchState.error}</div>;
    }
    if (searchState.items.length === 0) {
      return <div className="px-2 py-6 text-center text-body-sm text-ink-3">{t('wb.rightPanel.filesNoMatch')}</div>;
    }
    return (
      <div className="flex flex-col gap-0.5" data-testid="right-panel-files-flat">
        {searchState.items.map((item) => {
          const normalized = normalizeRelPath(item.path);
          const name = entryBaseName(normalized);
          const dir = entryParentDir(normalized);
          const status = statusByPath.get(normalized);
          const badge = status ? STATUS_BADGE_MAP[status] : undefined;
          const reviewCount = reviewCountByPath.get(normalized) ?? 0;
          const isSelected = item.kind === 'file' && activePreviewPath === normalized;
          return (
            <LocalEntryContextMenu
              key={`${item.kind}:${normalized}`}
              path={normalized}
              name={name}
              kind={item.kind}
              readOnly={readOnly}
              hasGitChanges={Boolean(status)}
              onOpen={() => (item.kind === 'file' ? onPreviewFile(normalized) : onRevealDir(normalized))}
              onOpenInEditor={() => onOpenInEditor(normalized)}
              onShowDiff={() => onShowDiff(normalized)}
              onNewFile={() => onStartCreate('create-file', item.kind === 'directory' ? normalized : dir)}
              onNewFolder={() => onStartCreate('create-folder', item.kind === 'directory' ? normalized : dir)}
              onOpenInTerminal={() => onOpenInTerminal(item.kind === 'directory' ? normalized : dir)}
              onMention={() => onMention(normalized)}
              onCopyPath={() => onCopyPath(normalized)}
              onRename={() => onStartRename(normalized, item.kind)}
              onDelete={() => onRequestDelete({ source: 'local', path: normalized, name, kind: item.kind })}
            >
              <div
                className={cn(
                  'group flex w-full items-center gap-1 rounded-control pr-1 transition-colors duration-100 hover:bg-hover',
                  isSelected && 'bg-hover font-medium',
                  item.ignored && 'opacity-60',
                )}
              >
                <button
                  type="button"
                  title={normalized}
                  data-testid={`right-panel-file-${normalized}`}
                  className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2 text-left"
                  onClick={() => {
                    if (item.kind === 'file') {
                      onPreviewFile(normalized);
                    } else {
                      onRevealDir(normalized);
                    }
                  }}
                  onDoubleClick={() => {
                    if (item.kind === 'file') onPreviewFile(normalized, undefined, true);
                  }}
                >
                  <FileTypeIcon path={normalized} folder={item.kind === 'directory'} className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1 truncate text-body-sm text-ink">
                    {renderHighlightedText(name, trimmedQuery)}
                  </span>
                  {dir ? (
                    <span className="max-w-28 shrink-0 truncate font-mono text-caption text-ink-3">{dir}</span>
                  ) : null}
                  {reviewCount > 0 ? (
                    <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-accent-tint px-1 text-micro font-medium text-accent-ink tabular-nums">
                      {reviewCount}
                    </span>
                  ) : null}
                  {badge ? (
                    <span className={cn('shrink-0 font-mono text-caption font-semibold', badge.cls)}>
                      {badge.letter}
                    </span>
                  ) : null}
                </button>
                {!readOnly ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t('wb.rightPanel.filesDelete')}
                    title={t('wb.rightPanel.filesDelete')}
                    data-testid={`right-panel-delete-${normalized}`}
                    onClick={() => onRequestDelete({ source: 'local', path: normalized, name, kind: item.kind })}
                    className="shrink-0 text-ink-3 opacity-0 transition-opacity hover:bg-red-tint hover:text-err group-hover:opacity-100 focus-visible:opacity-100"
                  >
                    <TrashIcon className="size-3" />
                  </Button>
                ) : null}
              </div>
            </LocalEntryContextMenu>
          );
        })}
        {searchState.truncated ? (
          <div
            data-testid="right-panel-files-truncated"
            className="px-2 py-1.5 text-center text-caption text-ink-3"
          >
            {t('wb.rightPanel.filesSearchTruncated', searchState.items.length)}
          </div>
        ) : null}
      </div>
    );
  }

  if (scope === 'turn' && turnTouchedPaths.length > 0) {
    return (
      <div className="flex flex-col gap-0.5" data-testid="right-panel-files-turn-list">
        {turnTouchedPaths.map((normalized) => {
          const name = entryBaseName(normalized);
          const dir = entryParentDir(normalized);
          const status = statusByPath.get(normalized);
          const badge = status ? STATUS_BADGE_MAP[status] : undefined;
          const reviewCount = reviewCountByPath.get(normalized) ?? 0;
          const isSelected = activePreviewPath === normalized;
          return (
            <div
              key={normalized}
              className={cn(
                'group flex w-full items-center gap-1 rounded-control pr-1 transition-colors duration-100 hover:bg-hover',
                isSelected && 'bg-hover font-medium',
              )}
            >
              <button
                type="button"
                title={normalized}
                onClick={() => onPreviewFile(normalized)}
                onDoubleClick={() => onPreviewFile(normalized, undefined, true)}
                className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2 text-left"
              >
                <FileTypeIcon path={normalized} className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate text-body-sm text-ink">{name}</span>
                {dir ? (
                  <span className="max-w-28 shrink-0 truncate font-mono text-caption text-ink-3">{dir}</span>
                ) : null}
                {reviewCount > 0 ? (
                  <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-accent-tint px-1 text-micro font-medium text-accent-ink tabular-nums">
                    {reviewCount}
                  </span>
                ) : null}
                {badge ? (
                  <span className={cn('shrink-0 font-mono text-caption font-semibold', badge.cls)}>
                    {badge.letter}
                  </span>
                ) : null}
              </button>
            </div>
          );
        })}
      </div>
    );
  }

  if (!rootDirState || (rootDirState.loading && !rootDirState.loaded && rootDirState.items.length === 0)) {
    return <div className="px-2 py-6 text-center text-body-sm text-ink-3">{t('wb.rightPanel.filesLoading')}</div>;
  }

  if (rootDirState.error && rootDirState.items.length === 0) {
    return (
      <div className="px-3 py-6 text-center text-body-sm text-err" data-testid="right-panel-files-error">
        {rootDirState.error}
      </div>
    );
  }

  if (rootDirState.items.length === 0 && !inlineEdit) {
    return <div className="px-2 py-6 text-center text-body-sm text-ink-3">{t('wb.rightPanel.filesEmpty')}</div>;
  }

  return (
    <div className="flex flex-col gap-0.5" data-testid="right-panel-files-tree">
      {inlineEdit &&
      (inlineEdit.kind === 'create-file' || inlineEdit.kind === 'create-folder') &&
      inlineEdit.dirPath === '' ? (
        <InlineNameRow
          depth={0}
          kind={inlineEdit.kind === 'create-folder' ? 'directory' : 'file'}
          initialValue=""
          placeholder={
            inlineEdit.kind === 'create-folder'
              ? t('wb.rightPanel.filesNewFolderPlaceholder')
              : t('wb.rightPanel.filesNewFilePlaceholder')
          }
          invalidLabel={t('wb.rightPanel.filesInvalidName')}
          onCommit={onCommitInline}
          onCancel={onCancelInline}
        />
      ) : null}
      <WorkspaceDirEntries
        dirPath=""
        depth={0}
        dirs={dirs}
        expandedDirs={expandedDirs}
        activePreviewPath={activePreviewPath}
        statusByPath={statusByPath}
        dirtyDirSet={dirtyDirSet}
        reviewCountByPath={reviewCountByPath}
        inlineEdit={inlineEdit}
        readOnly={readOnly}
        deleteLabel={t('wb.rightPanel.filesDelete')}
        loadingLabel={t('wb.rightPanel.filesLoading')}
        emptyDirLabel={t('wb.rightPanel.filesEmptyDir')}
        truncatedLabel={(count) => t('wb.rightPanel.filesTruncated', count)}
        newFilePlaceholder={t('wb.rightPanel.filesNewFilePlaceholder')}
        newFolderPlaceholder={t('wb.rightPanel.filesNewFolderPlaceholder')}
        invalidNameLabel={t('wb.rightPanel.filesInvalidName')}
        onToggleDir={onToggleDir}
        onPreviewFile={(path, pin) => onPreviewFile(path, undefined, pin)}
        onOpenInEditor={(path) => onOpenInEditor(path)}
        onShowDiff={onShowDiff}
        onOpenInTerminal={onOpenInTerminal}
        onMention={onMention}
        onCopyPath={onCopyPath}
        onStartCreate={onStartCreate}
        onStartRename={onStartRename}
        onCommitInline={onCommitInline}
        onCancelInline={onCancelInline}
        onRequestDelete={(target) => onRequestDelete({ source: 'local', ...target })}
      />
    </div>
  );
}
