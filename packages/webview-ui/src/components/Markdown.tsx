/**
 * Markdown 渲染：
 * - 不启用原始 HTML（react-markdown 默认不渲染），协议经 `transformMarkdownUrl` 白名单校验
 * - 外部链接（http/https/mailto）交由宿主或浏览器打开；本地文件链接（file://、绝对/相对路径，含行号）在编辑器中打开
 * - 支持直接在会话窗口中展示 Markdown 图片（`![alt](src)`）与指向本地图片的链接（`[name.jpg](file:///...)`），点击可放大预览
 * - 行内 Markdown 文件路径支持一键在面板内打开「Markdown 文件预览」；图片文件路径支持一键灯箱预览
 */
import { memo, useEffect, useState, type ComponentProps, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { LoadingState, ValuePill } from './beautifului/index.ts';
import {
  basenameOfPath,
  isImageFilePath,
  isSafeDataImageUrl,
  openExternalUrl,
  parseMarkdownLink,
  transformMarkdownUrl,
} from '../lib/markdownLinks.ts';
import { requestMarkdownImage, requestMarkdownPreview, useView } from '../store.ts';
import { isIdeWebviewEnvironment } from '../transport.ts';
import { postToHost } from '../vscode.ts';
import { CodeBlock } from './CodeBlock.tsx';
import { ImageLightbox } from './Images.tsx';
import { MermaidBlock } from './MermaidBlock.tsx';
import { ExternalLinkIcon, EyeIcon, ImageIcon } from './icons.tsx';
import { useT } from '../i18n.ts';

interface HastNodeLike {
  readonly type?: string;
  readonly tagName?: string;
  readonly value?: string;
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly children?: readonly HastNodeLike[];
}

interface LinkedLocalImage {
  readonly src: string;
  readonly path: string;
  readonly label: string;
}

function hastText(node: HastNodeLike): string {
  if (node.type === 'text' && typeof node.value === 'string') return node.value;
  if (!Array.isArray(node.children)) return '';
  return node.children.map(hastText).join('');
}

function hasDescendantTag(node: HastNodeLike | undefined, tagName: string): boolean {
  if (!node?.children) return false;
  for (const child of node.children) {
    if (child.type === 'element' && child.tagName === tagName) return true;
    if (hasDescendantTag(child, tagName)) return true;
  }
  return false;
}

function collectExplicitImageKeys(node: HastNodeLike | undefined, out: Set<string>, skipBlockContainers: boolean): void {
  if (!node?.children) return;
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    if (skipBlockContainers && (child.tagName === 'p' || child.tagName === 'ul' || child.tagName === 'ol' || child.tagName === 'blockquote')) {
      continue;
    }
    if (child.tagName === 'img') {
      const rawSrc = typeof child.properties?.src === 'string' ? child.properties.src : '';
      const safeSrc = transformMarkdownUrl(rawSrc, 'src');
      if (safeSrc) {
        out.add(safeSrc);
        const target = parseMarkdownLink(safeSrc);
        if (target?.kind === 'file') out.add(target.path);
      }
      continue;
    }
    collectExplicitImageKeys(child, out, skipBlockContainers);
  }
}

/** 提取段落或紧凑列表项中指向本地图片文件的 `<a href>`，自动在下方渲染会话内图片预览（与显式 `<img>` 去重）。 */
function extractLinkedLocalImages(node: HastNodeLike | undefined, skipBlockContainers: boolean): readonly LinkedLocalImage[] {
  if (!node?.children) return [];
  const explicitKeys = new Set<string>();
  collectExplicitImageKeys(node, explicitKeys, skipBlockContainers);
  const seenPaths = new Set<string>();
  const result: LinkedLocalImage[] = [];

  const visit = (current: HastNodeLike): void => {
    if (!current.children) return;
    for (const child of current.children) {
      if (child.type !== 'element') continue;
      if (skipBlockContainers && (child.tagName === 'p' || child.tagName === 'ul' || child.tagName === 'ol' || child.tagName === 'blockquote')) {
        continue;
      }
      if (child.tagName === 'a') {
        const rawHref = typeof child.properties?.href === 'string' ? child.properties.href : '';
        const safeHref = transformMarkdownUrl(rawHref, 'href');
        const target = parseMarkdownLink(safeHref);
        if (target?.kind === 'file' && isImageFilePath(target.path)) {
          if (!explicitKeys.has(safeHref) && !explicitKeys.has(target.path) && !seenPaths.has(target.path)) {
            seenPaths.add(target.path);
            const label = hastText(child).trim() || basenameOfPath(target.path);
            result.push({ src: safeHref, path: target.path, label });
          }
        }
        continue;
      }
      visit(child);
    }
  };

  visit(node);
  return result;
}

function useMarkdownImageEntry(src: string | undefined) {
  const key = src?.trim() ?? '';
  const inlineDataUrl = isSafeDataImageUrl(key) ? key : undefined;
  const entry = useView((s) => (key && !inlineDataUrl ? s.markdownImages[key] : undefined));

  useEffect(() => {
    if (!key || inlineDataUrl || entry !== undefined) return;
    requestMarkdownImage(key);
  }, [key, inlineDataUrl, entry]);

  if (inlineDataUrl) {
    return { status: 'loaded' as const, dataUrl: inlineDataUrl, resolvedPath: undefined, error: undefined };
  }
  return entry;
}

function MarkdownLink({ href, children }: ComponentProps<'a'>) {
  const t = useT();
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const target = parseMarkdownLink(href);
  const isLocalImage = target?.kind === 'file' && isImageFilePath(target.path);
  const isIde = isIdeWebviewEnvironment();
  const imageEntry = useView((s) => (href && isLocalImage && !isIde ? s.markdownImages[href.trim()] : undefined));

  const handleClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
    if (!target) return;
    if (target.kind === 'external') {
      openExternalUrl(target.url);
      return;
    }
    if (target.kind === 'file') {
      if (isLocalImage && !isIde && href) {
        if (!imageEntry) requestMarkdownImage(href);
        setLightboxOpen(true);
        return;
      }
      postToHost({
        type: 'openFile',
        payload: {
          path: target.path,
          ...(target.startLine ? { startLine: target.startLine } : {}),
          ...(target.endLine ? { endLine: target.endLine } : {}),
        },
      });
      return;
    }
    if (target.kind === 'anchor' && typeof document !== 'undefined') {
      const id = target.hash.slice(1);
      if (id) document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });
    }
  };

  const title = target?.kind === 'file' ? t('file.open', target.path) : href;

  return (
    <>
      <a href={href} onClick={handleClick} title={title}>
        {children}
      </a>
      {lightboxOpen && isLocalImage && target?.kind === 'file' && imageEntry?.dataUrl && typeof document !== 'undefined'
        ? createPortal(
            <ImageLightbox
              src={imageEntry.dataUrl}
              label={basenameOfPath(target.path)}
              onClose={() => setLightboxOpen(false)}
            />,
            document.body,
          )
        : null}
    </>
  );
}

function MarkdownImage({
  src,
  alt,
  mode = 'explicit',
  filePath,
}: {
  src: string | undefined;
  alt?: string | undefined;
  mode?: 'explicit' | 'linked';
  filePath?: string | undefined;
}) {
  const t = useT();
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [dimensions, setDimensions] = useState<{ readonly width: number; readonly height: number } | undefined>(undefined);
  const entry = useMarkdownImageEntry(src);
  const parsed = parseMarkdownLink(src);
  const openablePath = filePath ?? (parsed?.kind === 'file' ? parsed.path : undefined) ?? entry?.resolvedPath;
  const label = alt?.trim() || (openablePath ? basenameOfPath(openablePath) : '') || t('image.label');
  const canOpenInIde = Boolean(openablePath && isIdeWebviewEnvironment());

  const handleOpenFile = (): void => {
    if (!openablePath) return;
    postToHost({ type: 'openFile', payload: { path: openablePath } });
  };

  if (!src?.trim()) {
    if (mode === 'linked') return null;
    return <ImagePlaceholder alt={alt} />;
  }

  if (entry?.status === 'loaded' && entry.dataUrl) {
    return (
      <Card className="md-image-card my-2.5 inline-flex max-w-full flex-col gap-0 overflow-hidden rounded-xl border-line bg-surface py-0 shadow-xs">
        <button
          type="button"
          className="group/mdimg relative flex max-w-full cursor-zoom-in items-center justify-center bg-field/40 p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          onClick={() => setLightboxOpen(true)}
          aria-label={t('image.view', label)}
          title={t('image.view', label)}
        >
          <img
            src={entry.dataUrl}
            alt={label}
            loading="lazy"
            onLoad={(event) => {
              const { naturalWidth, naturalHeight } = event.currentTarget;
              if (naturalWidth > 0 && naturalHeight > 0) {
                setDimensions({ width: naturalWidth, height: naturalHeight });
              }
            }}
            className="block max-h-[380px] max-w-full object-contain"
          />
        </button>
        <div className="flex items-center justify-between gap-2 border-t border-line/60 bg-inset/50 px-2.5 py-1.5 text-[11px] text-ink-2">
          <span className="inline-flex min-w-0 items-center gap-1.5" title={openablePath ?? label}>
            <ImageIcon className="size-3.5 shrink-0 text-ink-3" />
            <span className="truncate">{label}</span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5">
            {dimensions ? (
              <ValuePill className="tabular-nums">
                {dimensions.width} × {dimensions.height}
              </ValuePill>
            ) : null}
            {canOpenInIde ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="shrink-0 text-ink-2 hover:text-ink"
                title={t('file.open', openablePath!)}
                onClick={handleOpenFile}
              >
                <ExternalLinkIcon className="size-3" />
                <span>{t('markdown.imageOpenFile')}</span>
              </Button>
            ) : null}
          </span>
        </div>
        {lightboxOpen && typeof document !== 'undefined'
          ? createPortal(
              <ImageLightbox
                src={entry.dataUrl}
                label={label}
                onClose={() => setLightboxOpen(false)}
                {...(canOpenInIde ? { onOpenFile: handleOpenFile } : {})}
              />,
              document.body,
            )
          : null}
      </Card>
    );
  }

  if (entry?.status === 'error') {
    if (mode === 'linked') return null;
    return <ImagePlaceholder alt={alt ?? label} openablePath={canOpenInIde ? openablePath : undefined} />;
  }

  return (
    <Card
      data-testid="md-image-loading"
      className="my-2 inline-flex h-24 w-52 max-w-full items-center justify-center gap-0 rounded-xl border-line bg-field/55 px-3 py-0 shadow-none"
    >
      <LoadingState variant="Dots" label={t('markdown.imageLoading')} />
    </Card>
  );
}

function LinkedImageGallery({ images }: { images: readonly LinkedLocalImage[] }) {
  return (
    <div className="md-linked-images my-2 flex flex-wrap items-start gap-2.5">
      {images.map((img) => (
        <MarkdownImage key={img.path} src={img.src} alt={img.label} filePath={img.path} mode="linked" />
      ))}
    </div>
  );
}

const components: Components = {
  a: (props: ComponentProps<'a'>) => <MarkdownLink {...props} />,
  p: ({ node, children }: ComponentProps<'p'> & ExtraProps) => {
    const hastNode = node as HastNodeLike | undefined;
    const linkedImages = extractLinkedLocalImages(hastNode, false);
    const hasImg = hasDescendantTag(hastNode, 'img');
    return (
      <>
        {hasImg ? <div className="md-p">{children}</div> : <p>{children}</p>}
        {linkedImages.length > 0 ? <LinkedImageGallery images={linkedImages} /> : null}
      </>
    );
  },
  li: ({ node, children }: ComponentProps<'li'> & ExtraProps) => {
    const hastNode = node as HastNodeLike | undefined;
    const linkedImages = extractLinkedLocalImages(hastNode, true);
    return (
      <li>
        {children}
        {linkedImages.length > 0 ? <LinkedImageGallery images={linkedImages} /> : null}
      </li>
    );
  },
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children }) => {
    const text = String(children ?? '');
    const lang = /language-([\w+#.-]+)/u.exec(className ?? '')?.[1];
    const cleanCode = text.replace(/\n$/u, '');
    if (lang?.toLowerCase() === 'mermaid') return <MermaidBlock code={cleanCode} />;
    // 带语言标记或多行的是代码块，其余是行内代码
    if (lang || text.includes('\n')) return <CodeBlock code={cleanCode} {...(lang ? { lang } : {})} />;
    const file = parseFileRef(text);
    if (file) return <FileRef text={text} file={file} />;
    return <code className="inline-code">{children}</code>;
  },
  table: ({ children }) => (
    <div className="table-wrap w-full overflow-hidden rounded-xl border border-line bg-surface shadow-xs">
      <Table className="text-[0.92em]">{children}</Table>
    </div>
  ),
  thead: ({ children }) => (
    <TableHeader className="bg-inset/70 [&_tr]:border-b [&_tr]:border-line/70">{children}</TableHeader>
  ),
  tbody: ({ children }) => <TableBody>{children}</TableBody>,
  tfoot: ({ children }) => <TableFooter className="border-line/70 bg-inset/50">{children}</TableFooter>,
  tr: ({ children }) => <TableRow className="border-line/65 hover:bg-hover/40">{children}</TableRow>,
  th: ({ children, style }) => (
    <TableHead
      style={style}
      className="h-auto px-3 py-2 text-[0.88em] font-semibold whitespace-normal text-ink-2 [text-wrap:pretty]"
    >
      {children}
    </TableHead>
  ),
  td: ({ children, style }) => (
    <TableCell
      style={style}
      className="px-3 py-2 align-top whitespace-normal text-ink [text-wrap:pretty]"
    >
      {children}
    </TableCell>
  ),
  img: ({ src, alt }) => <MarkdownImage src={src} alt={alt} mode="explicit" />,
};

export interface FileRefTarget {
  readonly path: string;
  readonly startLine?: number;
  readonly endLine?: number;
}

/**
 * 行内代码像不像一个文件路径（`src/utils/date.ts`、`packages/a/b.tsx:12`、`./x.py:3-9`）。
 * 要求带目录和扩展名：`Date.UTC`、`a/b` 这类不算，免得把普通代码变成链接。
 */
export function parseFileRef(text: string): FileRefTarget | undefined {
  const match = /^((?:\.{1,2}\/|\/)?(?:[\w@.+-]+\/)+[\w@.+-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?::(\d+)(?:-(\d+))?)?$/u.exec(text);
  if (!match?.[1]) return undefined;
  const startLine = match[2] ? Number(match[2]) : undefined;
  const endLine = match[3] ? Number(match[3]) : undefined;
  return { path: match[1], ...(startLine ? { startLine } : {}), ...(startLine && endLine && endLine >= startLine ? { endLine } : {}) };
}

/** 回复里提到的文件：点击在编辑器里打开；如果是 Markdown 或图片文件，右侧附带面板内预览按钮。 */
function FileRef({ text, file }: { text: string; file: FileRefTarget }) {
  const t = useT();
  const [imagePreviewOpen, setImagePreviewOpen] = useState(false);
  const isMd = /\.(?:md|markdown|mdx)$/iu.test(file.path);
  const isImage = !isMd && isImageFilePath(file.path);
  const imageEntry = useView((s) => (isImage ? s.markdownImages[file.path] : undefined));

  const openImagePreview = (): void => {
    if (!imageEntry) requestMarkdownImage(file.path);
    setImagePreviewOpen(true);
  };

  return (
    <span className="inline-flex items-center gap-0.5 align-baseline">
      <button
        type="button"
        className="inline-code inline-code--link select-text"
        title={t('file.open', file.path)}
        onClick={() => {
          const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
          if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
          postToHost({ type: 'openFile', payload: file });
        }}
      >
        {text}
      </button>
      {isMd ? (
        <button
          type="button"
          className="inline-flex size-4.5 items-center justify-center rounded-tight text-ink-3 transition-colors duration-100 hover:bg-hover-2 hover:text-accent-ink"
          title={t('markdown.preview', file.path)}
          aria-label={t('markdown.preview', file.path)}
          data-testid={`preview-md-${file.path}`}
          onClick={() => requestMarkdownPreview(file.path)}
        >
          <EyeIcon className="size-3" />
        </button>
      ) : null}
      {isImage ? (
        <button
          type="button"
          className="inline-flex size-4.5 items-center justify-center rounded-tight text-ink-3 transition-colors duration-100 hover:bg-hover-2 hover:text-accent-ink"
          title={t('markdown.imagePreview', file.path)}
          aria-label={t('markdown.imagePreview', file.path)}
          data-testid={`preview-img-${file.path}`}
          onClick={openImagePreview}
        >
          <EyeIcon className="size-3" />
        </button>
      ) : null}
      {imagePreviewOpen && imageEntry?.dataUrl && typeof document !== 'undefined'
        ? createPortal(
            <ImageLightbox
              src={imageEntry.dataUrl}
              label={basenameOfPath(file.path)}
              onClose={() => setImagePreviewOpen(false)}
              {...(isIdeWebviewEnvironment()
                ? { onOpenFile: () => postToHost({ type: 'openFile', payload: file }) }
                : {})}
            />,
            document.body,
          )
        : null}
    </span>
  );
}

/** 显式 `![alt](src)` 无法加载时的降级占位；本地图片支持点击转交编辑器打开。 */
function ImagePlaceholder({ alt, openablePath }: { alt: string | undefined; openablePath?: string | undefined }) {
  const t = useT();
  const text = alt ? t('markdown.imageAlt', alt) : t('markdown.image');
  if (openablePath) {
    return (
      <button
        type="button"
        className="md-image-placeholder inline-flex items-center gap-1 rounded-md border border-line bg-field/50 px-2 py-0.5 text-xs text-ink-2 transition-colors hover:bg-hover hover:text-ink"
        title={t('file.open', openablePath)}
        onClick={() => postToHost({ type: 'openFile', payload: { path: openablePath } })}
      >
        <ImageIcon className="size-3.5 shrink-0 text-ink-3" />
        <span>{text}</span>
      </button>
    );
  }
  return <span className="md-image-placeholder">{text}</span>;
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={transformMarkdownUrl} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
