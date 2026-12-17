import type { MouseEvent } from 'react';
import type { ArtifactItem } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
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
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  EyeIcon,
  MoreIcon,
  PencilIcon,
  RotateCcwIcon,
  SparkleIcon,
  TrashIcon,
} from '../../icons.tsx';
import { ArtifactKindGlyph } from './ArtifactKindIcon.tsx';
import { ArtifactKindSketch } from './ArtifactKindSketch.tsx';
import { artifactDaysLeft, findHighlightRange, isArtifactChanged } from './artifactModel.ts';

export interface ArtifactCardProps {
  readonly artifact: ArtifactItem;
  readonly remoteReadOnly: boolean;
  /** 位于「最近删除」：置灰示意页并显示恢复按钮。 */
  readonly deleted?: boolean;
  /** 搜索词，用于标题命中高亮。 */
  readonly query?: string;
  /** 当未按项目分组且跨多个项目浏览时，在元信息末尾展示所属项目名以便区分同名文件。 */
  readonly showProject?: boolean;
  /** Kettu 批量多选模式。 */
  readonly selecting?: boolean;
  readonly selected?: boolean;
  readonly onToggleSelection?: (event: MouseEvent<HTMLButtonElement>) => void;
  readonly onOpen: () => void;
  readonly onAskAgent?: () => void;
  readonly onOpenEditor: () => void;
  readonly onRename: () => void;
  readonly onCopyPath: () => void;
  readonly onDelete: () => void;
  readonly onRestore?: () => void;
}

function HighlightTitle({ text, query }: { readonly text: string; readonly query?: string }) {
  const hit = query ? findHighlightRange(text, query) : null;
  if (!hit) return <>{text}</>;
  return (
    <>
      {text.slice(0, hit.from)}
      <mark className="k-art__hit">{text.slice(hit.from, hit.to)}</mark>
      {text.slice(hit.to)}
    </>
  );
}

/**
 * Kettu Artifacts 同款产物卡片：
 * 顶部标题（多选框 / 未读蓝点 / 搜索命中高亮）+ 类型色块 / 版本 / 时间 / 项目名，
 * 下方浅灰内凹面板内是带类型色光晕的 16:10 真实摘要或 SVG 缩略页；
 * 支持悬停更多菜单、右键上下文菜单与批量多选。
 */
export function ArtifactCard({
  artifact,
  remoteReadOnly,
  deleted = false,
  query,
  showProject = false,
  selecting = false,
  selected = false,
  onToggleSelection,
  onOpen,
  onAskAgent,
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
  const projectLabel = artifact.projectName || t('wb.artifacts.card.noProject');
  const cardTitleTip = `${projectLabel} · ${artifact.relativePath} · ${t('wb.artifacts.card.version', artifact.version)}`;

  const handlePrimaryClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (selecting && onToggleSelection) {
      onToggleSelection(event);
      return;
    }
    onOpen();
  };

  const renderMenuItems = (Item: typeof DropdownMenuItem | typeof ContextMenuItem, Sep: typeof DropdownMenuSeparator | typeof ContextMenuSeparator) =>
    deleted ? (
      <>
        {onRestore ? (
          <Item className="gap-2 text-body-sm" onSelect={onRestore}>
            <RotateCcwIcon className="size-3.5 text-ink-2" />
            <span>{t('wb.artifacts.restore')}</span>
          </Item>
        ) : null}
        <Sep />
        <Item variant="destructive" className="gap-2 text-body-sm" onSelect={onDelete}>
          <TrashIcon className="size-3.5" />
          <span>{t('wb.artifacts.erase')}</span>
        </Item>
      </>
    ) : (
      <>
        <Item className="gap-2 text-body-sm" onSelect={onOpen}>
          <EyeIcon className="size-3.5 text-ink-2" />
          <span>{t('wb.artifacts.card.open')}</span>
        </Item>
        {onAskAgent ? (
          <Item className="gap-2 text-body-sm" onSelect={onAskAgent}>
            <SparkleIcon className="size-3.5 text-ink-2" />
            <span>{t('wb.artifacts.card.askAgent')}</span>
          </Item>
        ) : null}
        <Item className="gap-2 text-body-sm" onSelect={onOpenEditor}>
          <ExternalLinkIcon className="size-3.5 text-ink-2" />
          <span>{t('wb.artifacts.card.openEditor')}</span>
        </Item>
        <Item className="gap-2 text-body-sm" onSelect={onCopyPath}>
          <CopyIcon className="size-3.5 text-ink-2" />
          <span>{t('wb.artifacts.card.copyPath')}</span>
        </Item>
        <Item className="gap-2 text-body-sm" onSelect={onRename}>
          <PencilIcon className="size-3.5 text-ink-2" />
          <span>{t('wb.artifacts.card.rename')}</span>
        </Item>
        <Sep />
        <Item variant="destructive" className="gap-2 text-body-sm" onSelect={onDelete}>
          <TrashIcon className="size-3.5" />
          <span>{t('wb.artifacts.card.delete')}</span>
        </Item>
      </>
    );

  const cardInner = (
    <div
      data-testid={`artifact-card-${artifact.id}`}
      className="k-art"
      data-kind={artifact.kind}
      data-form="tile"
      data-gone={deleted ? 'deleted' : undefined}
      data-selecting={selecting || undefined}
      data-selected={selecting && selected ? '' : undefined}
    >
      <button
        type="button"
        data-artifact-card={artifact.id}
        onClick={handlePrimaryClick}
        aria-label={`${artifact.title} · ${kindName}`}
        aria-pressed={selecting ? selected : undefined}
        title={cardTitleTip}
        className="k-art__open"
      >
        <span className="k-art__head">
          <span className="k-art__top">
            {selecting ? (
              <span
                aria-hidden="true"
                className="k-art__chk"
                data-state={selected ? 'on' : 'off'}
                data-testid={`artifact-check-${artifact.id}`}
              >
                {selected ? <CheckIcon className="size-3" /> : null}
              </span>
            ) : null}
            <b className="k-art__name">
              {changed && !selecting ? (
                <i
                  className="k-art__dot"
                  data-testid={`artifact-changed-${artifact.id}`}
                  role="img"
                  aria-label={t('wb.artifacts.card.changed')}
                  title={t('wb.artifacts.card.changed')}
                />
              ) : null}
              <HighlightTitle text={artifact.title} query={query} />
            </b>
          </span>
          <span className="ui-as-meta k-art__meta" data-tile="">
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
                {showProject && artifact.projectName ? (
                  <>
                    <i className="k-art__sep">·</i>
                    <span className="k-art__host">{artifact.projectName}</span>
                  </>
                ) : null}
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
            <ArtifactKindSketch
              kind={artifact.kind}
              title={artifact.title}
              snippet={artifact.snippet}
              thumbnailDataUrl={artifact.thumbnailDataUrl}
            />
          </span>
        </span>
      </button>

      {deleted && onRestore && !remoteReadOnly && !selecting ? (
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

      {!remoteReadOnly && !selecting ? (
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
              {renderMenuItems(DropdownMenuItem, DropdownMenuSeparator)}
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      ) : null}
    </div>
  );

  if (remoteReadOnly || selecting) return cardInner;

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{cardInner}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-44">
        {renderMenuItems(ContextMenuItem, ContextMenuSeparator)}
      </ContextMenuContent>
    </ContextMenu>
  );
}
