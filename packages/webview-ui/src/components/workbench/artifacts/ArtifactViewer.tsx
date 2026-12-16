import type { ArtifactItem, ArtifactPreviewData } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useT } from '../../../i18n.ts';
import { relativeTime } from '../../../lib/time.ts';
import { formatFileSize } from '../files/filesHelpers.tsx';
import { CodeBlock } from '../../CodeBlock.tsx';
import { Markdown } from '../../Markdown.tsx';
import {
  ArrowLeftIcon,
  ExternalLinkIcon,
  InfoIcon,
  MoreIcon,
  PencilIcon,
  SpinnerIcon,
  TrashIcon,
} from '../../icons.tsx';
import { ArtifactKindIcon } from './ArtifactKindIcon.tsx';
import { parseDelimitedPreview } from './artifactModel.ts';

function DelimitedPreview({ content }: { readonly content: string }) {
  const { rows } = parseDelimitedPreview(content);
  if (rows.length === 0) {
    return <p className="text-body-sm text-ink-3">{content.slice(0, 200)}</p>;
  }
  const header = rows[0]!;
  const body = rows.slice(1);
  return (
    <Table className="min-w-max text-body-sm">
      <TableHeader>
        <TableRow>
          {header.map((cell, index) => (
            <TableHead key={index} className="h-9 px-3 text-body-sm font-semibold text-ink">
              {cell}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {body.map((row, rowIndex) => (
          <TableRow key={rowIndex}>
            {header.map((_, cellIndex) => (
              <TableCell key={cellIndex} className="px-3 py-2 text-ink-2 whitespace-pre-wrap">
                {row[cellIndex] ?? ''}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function ArtifactViewer({
  artifact,
  preview,
  remoteReadOnly,
  onBack,
  onOpenEditor,
  onRename,
  onDelete,
}: {
  readonly artifact: ArtifactItem;
  readonly preview: ArtifactPreviewData | undefined;
  readonly remoteReadOnly: boolean;
  readonly onBack: () => void;
  readonly onOpenEditor: () => void;
  readonly onRename: () => void;
  readonly onDelete: () => void;
}) {
  const t = useT();
  const matchedPreview = preview && preview.artifactId === artifact.id ? preview : undefined;
  const metaItems = [
    { label: t('wb.artifacts.metaProject'), value: artifact.projectName || t('wb.artifacts.card.noProject') },
    { label: t('wb.artifacts.metaUpdated'), value: relativeTime(artifact.updatedAt, t) },
    { label: t('wb.artifacts.metaSize'), value: formatFileSize(artifact.size) || '—' },
    { label: t('wb.artifacts.metaVersion'), value: t('wb.artifacts.card.version', artifact.version) },
    { label: t('wb.artifacts.metaPath'), value: artifact.relativePath },
    {
      label: t('wb.artifacts.metaOrigin'),
      value:
        artifact.origin === 'imported'
          ? t('wb.artifacts.originImported')
          : t('wb.artifacts.originWorkspace'),
    },
  ];

  let body: React.ReactNode;
  if (!matchedPreview) {
    body = (
      <div className="flex items-center justify-center gap-2 py-16 text-body text-ink-3" data-testid="artifact-preview-loading">
        <SpinnerIcon className="size-4" />
        <span>{t('wb.artifacts.previewLoading')}</span>
      </div>
    );
  } else if (matchedPreview.error) {
    body = (
      <div className="py-10 text-center text-body text-err" data-testid="artifact-preview-error">
        {t('wb.artifacts.previewError', matchedPreview.error)}
      </div>
    );
  } else if (matchedPreview.previewKind === 'unsupported') {
    body = (
      <div
        className="flex flex-col items-center justify-center gap-2.5 py-14 text-center"
        data-testid="artifact-preview-unsupported"
      >
        <span className="inline-flex size-10 items-center justify-center rounded-xl bg-field text-ink-3">
          <InfoIcon className="size-5" />
        </span>
        <p className="text-[14px] font-medium text-ink">{t('wb.artifacts.previewUnsupportedTitle')}</p>
        <p className="max-w-[360px] text-body-sm leading-relaxed text-ink-2">
          {t('wb.artifacts.previewUnsupportedDesc', artifact.format.toUpperCase())}
        </p>
        <Button type="button" variant="outline" size="sm" className="mt-2" onClick={onOpenEditor}>
          <ExternalLinkIcon className="size-3.5" />
          <span>{t('wb.artifacts.openInEditor')}</span>
        </Button>
      </div>
    );
  } else if (matchedPreview.previewKind === 'markdown') {
    body = (
      <div className="px-1" data-testid="artifact-preview-markdown">
        <Markdown text={matchedPreview.content ?? ''} />
      </div>
    );
  } else if (matchedPreview.previewKind === 'image') {
    body = (
      <div className="flex items-center justify-center py-2">
        <img
          src={matchedPreview.dataUrl}
          alt={artifact.title}
          data-testid="artifact-preview-image"
          className="max-h-[70vh] max-w-full rounded-xl object-contain shadow-card"
        />
      </div>
    );
  } else if (matchedPreview.previewKind === 'csv') {
    body = (
      <div className="overflow-hidden rounded-xl border border-line/70" data-testid="artifact-preview-csv">
        <DelimitedPreview content={matchedPreview.content ?? ''} />
      </div>
    );
  } else if (matchedPreview.previewKind === 'html') {
    body = (
      <div className="flex flex-col gap-3" data-testid="artifact-preview-html">
        <p className="text-caption text-ink-3">{t('wb.artifacts.previewHtmlHint')}</p>
        <CodeBlock code={matchedPreview.content ?? ''} lang="html" />
      </div>
    );
  } else {
    body = (
      <div data-testid="artifact-preview-text">
        <CodeBlock code={matchedPreview.content ?? ''} variant="plain" />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas" data-testid="artifacts-viewer">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line/60 bg-surface/70 px-3">
        <Button type="button" variant="ghost" size="xs" data-testid="artifact-viewer-back" onClick={onBack}>
          <ArrowLeftIcon className="size-3.5" />
          <span>{t('wb.artifacts.backToList')}</span>
        </Button>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg bg-field">
            <ArtifactKindIcon kind={artifact.kind} className="size-3.5" />
          </span>
          <span className="truncate text-body font-semibold text-ink">{artifact.title}</span>
          <span className="hidden shrink-0 rounded-full bg-field px-2 py-0.5 text-caption text-ink-2 sm:inline-flex">
            {artifact.format.toUpperCase()}
          </span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="artifact-viewer-open-editor"
          onClick={onOpenEditor}
        >
          <ExternalLinkIcon className="size-3.5" />
          <span className="hidden sm:inline">{t('wb.artifacts.openInEditor')}</span>
        </Button>
        {!remoteReadOnly ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="artifact-viewer-menu"
                aria-label={t('wb.artifacts.renameTitle')}
                title={t('wb.artifacts.renameTitle')}
              >
                <MoreIcon className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              <DropdownMenuItem className="gap-2 text-body-sm" onSelect={onRename}>
                <PencilIcon className="size-3.5 text-ink-2" />
                <span>{t('wb.artifacts.card.rename')}</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" className="gap-2 text-body-sm" onSelect={onDelete}>
                <TrashIcon className="size-3.5" />
                <span>{t('wb.artifacts.card.delete')}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex w-full max-w-[920px] flex-col gap-4 px-6 py-6">
          <dl
            className="grid grid-cols-1 gap-x-6 gap-y-2.5 rounded-2xl bg-field/55 px-4 py-3.5 text-body-sm dark:bg-surface/65 sm:grid-cols-2"
            data-testid="artifact-viewer-meta"
          >
            {metaItems.map((item) => (
              <div key={item.label} className="flex min-w-0 items-center gap-2">
                <dt className="w-16 shrink-0 text-caption text-ink-3">{item.label}</dt>
                <dd className="min-w-0 flex-1 truncate font-mono text-caption text-ink-2" title={item.value}>
                  {item.value}
                </dd>
              </div>
            ))}
          </dl>

          {matchedPreview?.truncated ? (
            <p className="rounded-xl bg-orange-tint/60 px-3.5 py-2 text-caption text-ink-2">
              {t('wb.artifacts.previewTruncated')}
            </p>
          ) : null}

          <section className="rounded-2xl bg-surface p-4 shadow-card" data-testid="artifact-viewer-preview">
            {body}
          </section>
        </div>
      </ScrollArea>
    </div>
  );
}
