import type { ArtifactItem } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useT, type MessageKey } from '../../../i18n.ts';
import { relativeTime } from '../../../lib/time.ts';
import {
  CopyIcon,
  ExternalLinkIcon,
  MoreIcon,
  PencilIcon,
  RotateCcwIcon,
  TrashIcon,
} from '../../icons.tsx';
import { ArtifactKindGlyph } from './ArtifactKindIcon.tsx';
import { ArtifactKindSketch } from './ArtifactKindSketch.tsx';
import { artifactDaysLeft, isArtifactChanged } from './artifactModel.ts';

export interface ArtifactCardProps {
  readonly artifact: ArtifactItem;
  readonly remoteReadOnly: boolean;
  /** 位于「最近删除」：置灰示意页并显示恢复按钮。 */
  readonly deleted?: boolean;
  readonly onOpen: () => void;
  readonly onOpenEditor: () => void;
  readonly onRename: () => void;
  readonly onCopyPath: () => void;
  readonly onDelete: () => void;
  readonly onRestore?: () => void;
}

/**
 * Kettu Artifacts 同款产物卡片：
 * 顶部标题（未读圆点）+ 类型色块 / 版本 / 时间行，下方浅灰内凹面板内是带类型色光晕的 16:10 示意页，
 * 右上角悬停显示更多菜单；位于回收站时整体降透明度并显示恢复入口。
 */
export function ArtifactCard({
  artifact,
  remoteReadOnly,
  deleted = false,
  onOpen,
  onOpenEditor,
  onRename,
  onCopyPath,
  onDelete,
  onRestore,
}: ArtifactCardProps) {
  const t = useT();
  const changed = !deleted && isArtifactChanged(artifact);
  const kindName = t(`wb.artifacts.kind.${artifact.kind}` as MessageKey);
  const deletedDays = deleted && artifact.deletedAt !== undefined ? artifactDaysLeft(artifact.deletedAt) : undefined;

  return (
    <div
      data-testid={`artifact-card-${artifact.id}`}
      className="k-art"
      data-kind={artifact.kind}
      data-form="tile"
      data-gone={deleted ? 'deleted' : undefined}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${artifact.title} · ${kindName}`}
        className="k-art__open"
      >
        <span className="k-art__head">
          <span className="k-art__top">
            <b className="k-art__name">
              {changed ? (
                <i
                  className="k-art__dot"
                  data-testid={`artifact-changed-${artifact.id}`}
                  role="img"
                  aria-label={t('wb.artifacts.card.changed')}
                  title={t('wb.artifacts.card.changed')}
                />
              ) : null}
              {artifact.title}
            </b>
          </span>
          <span className="ui-as-meta k-art__meta">
            <span className="k-art__kmark" data-kind={artifact.kind}>
              <ArtifactKindGlyph kind={artifact.kind} className="size-[11px]" />
            </span>
            <span className="k-art__kind">{kindName}</span>
            {deleted ? (
              <>
                <i className="k-art__sep">·</i>
                <span className="k-art__what">{t('wb.artifacts.card.deleted')}</span>
                {deletedDays !== undefined ? (
                  <>
                    <i className="k-art__sep">·</i>
                    <span className="k-art__time">{t('wb.artifacts.card.daysLeft', deletedDays)}</span>
                  </>
                ) : null}
              </>
            ) : (
              <>
                <i className="k-art__sep">·</i>
                <span className="k-art__ver">{t('wb.artifacts.card.version', artifact.version)}</span>
                <i className="k-art__sep">·</i>
                <span className="k-art__time">{relativeTime(artifact.updatedAt, t)}</span>
              </>
            )}
          </span>
        </span>
        <span className="k-art__panel">
          <span aria-hidden="true" className="k-art__glow">
            <i />
            <i />
            <i />
          </span>
          <span className="k-art__page">
            <ArtifactKindSketch kind={artifact.kind} title={artifact.title} />
          </span>
        </span>
      </button>

      {deleted && onRestore && !remoteReadOnly ? (
        <span className="k-art__restore">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid={`artifact-restore-${artifact.id}`}
            onClick={onRestore}
          >
            <RotateCcwIcon className="size-3.5" />
            <span>{t('wb.artifacts.restore')}</span>
          </Button>
        </span>
      ) : null}

      {!remoteReadOnly ? (
        <span className="k-art__more">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid={`artifact-menu-${artifact.id}`}
                aria-label={t('wb.artifacts.card.more', artifact.title)}
                title={t('wb.artifacts.card.more', artifact.title)}
                className="k-art__more-btn"
              >
                <MoreIcon className="size-[15px]" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              {deleted ? (
                <>
                  {onRestore ? (
                    <DropdownMenuItem className="gap-2 text-body-sm" onSelect={onRestore}>
                      <RotateCcwIcon className="size-3.5 text-ink-2" />
                      <span>{t('wb.artifacts.restore')}</span>
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" className="gap-2 text-body-sm" onSelect={onDelete}>
                    <TrashIcon className="size-3.5" />
                    <span>{t('wb.artifacts.erase')}</span>
                  </DropdownMenuItem>
                </>
              ) : (
                <>
                  <DropdownMenuItem className="gap-2 text-body-sm" onSelect={onOpenEditor}>
                    <ExternalLinkIcon className="size-3.5 text-ink-2" />
                    <span>{t('wb.artifacts.card.openEditor')}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem className="gap-2 text-body-sm" onSelect={onCopyPath}>
                    <CopyIcon className="size-3.5 text-ink-2" />
                    <span>{t('wb.artifacts.card.copyPath')}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem className="gap-2 text-body-sm" onSelect={onRename}>
                    <PencilIcon className="size-3.5 text-ink-2" />
                    <span>{t('wb.artifacts.card.rename')}</span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" className="gap-2 text-body-sm" onSelect={onDelete}>
                    <TrashIcon className="size-3.5" />
                    <span>{t('wb.artifacts.card.delete')}</span>
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      ) : null}
    </div>
  );
}
