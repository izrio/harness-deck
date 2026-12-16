import type { RemoteStorageView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import {
  ChevronRightIcon,
  CloseIcon,
  CollapseAllIcon,
  EyeIcon,
  EyeOffIcon,
  FilePlusIcon,
  FileSearchIcon,
  FolderPlusIcon,
  HardDriveIcon,
  PencilIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  TextSearchIcon,
  UploadIcon,
} from '../../icons.tsx';
import { StorageVendorLogo } from '../../StorageVendorLogo.tsx';

export interface FilesExplorerToolbarProps {
  readonly effectiveSource: string;
  readonly activeStorage: RemoteStorageView | undefined;
  readonly remoteStorages: readonly RemoteStorageView[];
  readonly remoteBreadcrumbs: readonly { readonly id: string; readonly label: string }[];
  readonly canManageStorages: boolean;
  readonly readOnly: boolean;
  readonly query: string;
  readonly searchMode: 'file' | 'content';
  readonly scope: 'all' | 'turn';
  readonly turnTouchedCount: number;
  readonly hasExpandedDirs: boolean;
  readonly showHidden: boolean;
  readonly onSelectSource: (source: string) => void;
  readonly onEditStorage: (storage: RemoteStorageView) => void;
  readonly onAddStorage: () => void;
  readonly onSearchChange: (raw: string) => void;
  readonly onClearQuery: () => void;
  readonly onSearchModeChange: (mode: 'file' | 'content') => void;
  readonly onTriggerUpload: () => void;
  readonly onOpenMkdir: () => void;
  readonly onRefresh: () => void;
  readonly onScopeChange: (scope: 'all' | 'turn') => void;
  readonly onNewRootFile: () => void;
  readonly onCollapseAll: () => void;
  readonly onToggleShowHidden: () => void;
  readonly onSelectRemoteBreadcrumb: (id: string) => void;
}

export function FilesExplorerToolbar({
  effectiveSource,
  activeStorage,
  remoteStorages,
  remoteBreadcrumbs,
  canManageStorages,
  readOnly,
  query,
  searchMode,
  scope,
  turnTouchedCount,
  hasExpandedDirs,
  showHidden,
  onSelectSource,
  onEditStorage,
  onAddStorage,
  onSearchChange,
  onClearQuery,
  onSearchModeChange,
  onTriggerUpload,
  onOpenMkdir,
  onRefresh,
  onScopeChange,
  onNewRootFile,
  onCollapseAll,
  onToggleShowHidden,
  onSelectRemoteBreadcrumb,
}: FilesExplorerToolbarProps) {
  const t = useT();

  return (
    <>
      {/* 来源切换栏：本地工作区 / Google Cloud Storage / Google Drive / WebDAV */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-sidebar-border px-2.5 py-2">
        <Select value={effectiveSource} onValueChange={onSelectSource}>
          <SelectTrigger
            size="sm"
            data-testid="right-panel-files-source"
            className="min-w-0 flex-1 bg-surface/90 text-body-sm"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="local">
              <span className="inline-flex items-center gap-1.5">
                <HardDriveIcon className="size-3.5 text-ink-3" />
                <span>{t('wb.rightPanel.filesSourceLocal')}</span>
              </span>
            </SelectItem>
            {remoteStorages.map((storage) => (
              <SelectItem key={storage.id} value={storage.id}>
                <span className="inline-flex items-center gap-1.5">
                  <StorageVendorLogo kind={storage.kind} size="sm" />
                  <span className="truncate">{storage.name}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {activeStorage && canManageStorages ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="right-panel-files-edit-storage"
            aria-label={t('wb.rightPanel.filesEditStorage')}
            title={t('wb.rightPanel.filesEditStorage')}
            onClick={() => onEditStorage(activeStorage)}
            className="shrink-0 text-ink-2 hover:text-ink"
          >
            <PencilIcon className="size-3.5" />
          </Button>
        ) : null}

        {canManageStorages ? (
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            data-testid="right-panel-files-add-storage"
            aria-label={t('wb.rightPanel.filesAddStorage')}
            title={t('wb.rightPanel.filesAddStorage')}
            onClick={onAddStorage}
            className="shrink-0"
          >
            <PlusIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>

      {/* 搜索与模式切换 + 常用文件操作工具栏 */}
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-sidebar-border px-2.5 py-2">
        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
            <Input
              size="sm"
              value={query}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder={
                effectiveSource === 'local' && searchMode === 'content'
                  ? t('wb.rightPanel.filesContentSearch')
                  : t('wb.rightPanel.filesSearch')
              }
              aria-label={
                effectiveSource === 'local' && searchMode === 'content'
                  ? t('wb.rightPanel.filesContentSearch')
                  : t('wb.rightPanel.filesSearch')
              }
              data-testid="right-panel-files-search"
              className={cn(
                'bg-surface/90 pl-8 text-body-sm',
                effectiveSource === 'local' ? 'pr-16' : 'pr-7',
              )}
            />
            <div className="absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5">
              {query ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t('common.close')}
                  onClick={onClearQuery}
                  className="text-ink-3 hover:bg-hover hover:text-ink"
                >
                  <CloseIcon className="size-3" />
                </Button>
              ) : null}
              {effectiveSource === 'local' ? (
                <>
                  <Button
                    type="button"
                    variant={searchMode === 'file' ? 'secondary' : 'ghost'}
                    size="icon-xs"
                    aria-label={t('wb.rightPanel.filesModeFile')}
                    title={t('wb.rightPanel.filesModeFile')}
                    aria-pressed={searchMode === 'file'}
                    data-testid="right-panel-files-mode-file"
                    onClick={() => onSearchModeChange('file')}
                  >
                    <FileSearchIcon className="size-3" />
                  </Button>
                  <Button
                    type="button"
                    variant={searchMode === 'content' ? 'secondary' : 'ghost'}
                    size="icon-xs"
                    aria-label={t('wb.rightPanel.filesModeContent')}
                    title={t('wb.rightPanel.filesModeContent')}
                    aria-pressed={searchMode === 'content'}
                    data-testid="right-panel-files-mode-content"
                    onClick={() => onSearchModeChange('content')}
                  >
                    <TextSearchIcon className="size-3" />
                  </Button>
                </>
              ) : null}
            </div>
          </div>
          {!readOnly ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                data-testid="right-panel-files-upload"
                aria-label={t('wb.rightPanel.filesUpload')}
                title={t('wb.rightPanel.filesUpload')}
                onClick={onTriggerUpload}
              >
                <UploadIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                data-testid="right-panel-files-mkdir"
                aria-label={t('wb.rightPanel.filesNewFolder')}
                title={t('wb.rightPanel.filesNewFolder')}
                onClick={onOpenMkdir}
              >
                <FolderPlusIcon className="size-3.5" />
              </Button>
            </>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            data-testid="right-panel-files-refresh"
            aria-label={t('wb.rightPanel.filesRefresh')}
            title={t('wb.rightPanel.filesRefresh')}
            onClick={onRefresh}
          >
            <RefreshIcon className="size-3.5" />
          </Button>
        </div>

        {/* 本地模式次级操作条 */}
        {effectiveSource === 'local' ? (
          <div className="flex items-center justify-between gap-1">
            {turnTouchedCount > 0 ? (
              <div
                className="inline-flex items-center rounded-lg bg-field/80 p-0.5 text-caption"
                data-testid="right-panel-files-scope"
              >
                <button
                  type="button"
                  data-testid="right-panel-files-scope-all"
                  onClick={() => onScopeChange('all')}
                  className={cn(
                    'rounded-md px-2 py-0.5 transition-colors',
                    scope === 'all' ? 'bg-surface font-medium text-ink shadow-hairline' : 'text-ink-3 hover:text-ink',
                  )}
                >
                  {t('wb.rightPanel.filesScopeAll')}
                </button>
                <button
                  type="button"
                  data-testid="right-panel-files-scope-turn"
                  onClick={() => onScopeChange('turn')}
                  className={cn(
                    'rounded-md px-2 py-0.5 transition-colors tabular-nums',
                    scope === 'turn' ? 'bg-surface font-medium text-ink shadow-hairline' : 'text-ink-3 hover:text-ink',
                  )}
                >
                  {t('wb.rightPanel.filesScopeTurn', turnTouchedCount)}
                </button>
              </div>
            ) : (
              <span className="truncate text-caption text-ink-3">{t('wb.rightPanel.files')}</span>
            )}

            <div className="flex shrink-0 items-center gap-0.5">
              {!readOnly ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid="right-panel-files-new-file"
                  aria-label={t('wb.rightPanel.filesNewFile')}
                  title={t('wb.rightPanel.filesNewFile')}
                  onClick={onNewRootFile}
                  className="text-ink-3 hover:text-ink"
                >
                  <FilePlusIcon className="size-3.5" />
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={!hasExpandedDirs}
                data-testid="right-panel-files-collapse-all"
                aria-label={t('wb.rightPanel.filesCollapseAll')}
                title={t('wb.rightPanel.filesCollapseAll')}
                onClick={onCollapseAll}
                className="text-ink-3 hover:text-ink"
              >
                <CollapseAllIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant={!showHidden ? 'secondary' : 'ghost'}
                size="icon-xs"
                data-testid="right-panel-files-toggle-hidden"
                aria-label={showHidden ? t('wb.rightPanel.filesHideHidden') : t('wb.rightPanel.filesShowHidden')}
                title={showHidden ? t('wb.rightPanel.filesHideHidden') : t('wb.rightPanel.filesShowHidden')}
                aria-pressed={!showHidden}
                onClick={onToggleShowHidden}
                className="text-ink-3 hover:text-ink"
              >
                {showHidden ? <EyeIcon className="size-3.5" /> : <EyeOffIcon className="size-3.5" />}
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {/* 远端面包屑导航 */}
      {effectiveSource !== 'local' && remoteBreadcrumbs.length > 0 ? (
        <div
          className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-sidebar-border px-2.5 py-1.5 text-caption text-ink-3"
          data-testid="right-panel-remote-breadcrumbs"
        >
          {remoteBreadcrumbs.map((crumb, idx) => {
            const isLast = idx === remoteBreadcrumbs.length - 1;
            return (
              <span key={`${crumb.id}:${idx}`} className="inline-flex min-w-0 items-center gap-0.5">
                {idx > 0 ? <ChevronRightIcon className="size-3 shrink-0 text-ink-3/70" /> : null}
                <button
                  type="button"
                  disabled={isLast}
                  onClick={() => onSelectRemoteBreadcrumb(crumb.id)}
                  className={cn(
                    'max-w-[120px] truncate rounded px-1 py-0.5 transition-colors',
                    isLast ? 'font-medium text-ink' : 'hover:bg-hover hover:text-ink',
                  )}
                >
                  {crumb.label}
                </button>
              </span>
            );
          })}
        </div>
      ) : null}
    </>
  );
}
