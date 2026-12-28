/**
 * Markdown 渲染：
 * - 不启用原始 HTML（react-markdown 默认不渲染），协议经 `transformMarkdownUrl` 白名单校验
 * - 外部链接（http/https/mailto）交由宿主或浏览器打开；本地文件链接（file://、绝对/相对路径，含行号）在编辑器中打开
 * - 支持直接在会话窗口中展示 Markdown 图片（`![alt](src)`）与指向本地图片的链接（`[name.jpg](file:///...)`），点击可放大预览
 * - 行内 Markdown 文件路径支持一键在面板内打开「Markdown 文件预览」；图片文件路径支持一键灯箱预览
 */
import { memo, useEffect, useMemo, useRef, useState, type ComponentProps, type MouseEvent } from 'react';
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
  normalizeLocalImagePath,
  openExternalUrl,
  parseMarkdownLink,
  transformMarkdownUrl,
} from '../lib/markdownLinks.ts';
import {
  getState,
  requestMarkdownImage,
  requestMarkdownPreview,
  revalidateMarkdownImage,
  useView,
  type MarkdownImageEntry,
} from '../store.ts';
import { isIdeWebviewEnvironment } from '../transport.ts';
import { postToHost } from '../vscode.ts';
import { CodeBlock } from './CodeBlock.tsx';
import { ImageLightbox, type ImageLightboxItem } from './Images.tsx';
import { MarkdownStreamingContext } from './markdownContext.ts';
import { MermaidBlock } from './MermaidBlock.tsx';
import { ExternalLinkIcon, EyeIcon, ImageIcon } from './icons.tsx';
import { useT } from '../i18n.ts';

interface HastNodeLike {
  readonly type?: string;
  readonly tagName?: string;
  readonly value?: string;
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly children?: readonly HastNodeLike[];
  data?: Record<string, unknown>;
}

interface LinkedLocalImage {
  readonly src: string;
  readonly path: string;
  readonly label: string;
  /** 同一消息中已出现过的显式本地图片与更早的链接图片 src，用于按 resolvedPath 二次去重。 */
  readonly dedupeAgainstSrcs: readonly string[];
}

const LINKED_LOCAL_IMAGES_DATA_KEY = 'haloLinkedLocalImages';
const EMPTY_LINKED_IMAGES: readonly LinkedLocalImage[] = [];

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

function collectExplicitImages(
  node: HastNodeLike | undefined,
  keys: Set<string>,
  fileSrcs: string[],
  seenFileSrcs: Set<string>,
): void {
  if (!node?.children) return;
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    if (child.tagName === 'img') {
      const rawSrc = typeof child.properties?.src === 'string' ? child.properties.src : '';
      const safeSrc = transformMarkdownUrl(rawSrc, 'src');
      if (safeSrc) {
        keys.add(safeSrc);
        const target = parseMarkdownLink(safeSrc);
        if (target?.kind === 'file') {
          keys.add(normalizeLocalImagePath(target.path));
          if (!seenFileSrcs.has(safeSrc)) {
            seenFileSrcs.add(safeSrc);
            fileSrcs.push(safeSrc);
          }
        }
      }
      continue;
    }
    collectExplicitImages(child, keys, fileSrcs, seenFileSrcs);
  }
}

/** 提取段落或紧凑列表项中指向本地图片文件的 `<a href>`，跨整条消息与显式 `<img>` 及更早出现的链接去重。 */
function extractLinkedLocalImages(
  node: HastNodeLike,
  skipBlockContainers: boolean,
  explicitKeys: ReadonlySet<string>,
  explicitFileSrcs: readonly string[],
  seenLinkedKeys: Set<string>,
  emittedLinkedSrcs: string[],
): readonly LinkedLocalImage[] {
  if (!node.children) return EMPTY_LINKED_IMAGES;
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
          const normalizedPath = normalizeLocalImagePath(target.path);
          if (
            !explicitKeys.has(safeHref) &&
            !explicitKeys.has(normalizedPath) &&
            !seenLinkedKeys.has(safeHref) &&
            !seenLinkedKeys.has(normalizedPath)
          ) {
            const dedupeAgainstSrcs =
              explicitFileSrcs.length > 0 || emittedLinkedSrcs.length > 0
                ? [...explicitFileSrcs, ...emittedLinkedSrcs]
                : [];
            seenLinkedKeys.add(safeHref);
            seenLinkedKeys.add(normalizedPath);
            emittedLinkedSrcs.push(safeHref);
            const label = hastText(child).trim() || basenameOfPath(target.path);
            result.push({ src: safeHref, path: target.path, label, dedupeAgainstSrcs });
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

/**
 * Rehype 插件：扫描整条 Markdown 消息，预先标注每个 `<p>` / `<li>` 需要自动展开的本地图片链接；
 * 任一位置已通过显式 `![alt](src)` 展示的图片，或更早段落已自动展开过的同一图片，均不再重复展示。
 */
function rehypeAnnotateLinkedLocalImages() {
  return (tree: HastNodeLike): void => {
    const explicitKeys = new Set<string>();
    const explicitFileSrcs: string[] = [];
    const seenExplicitFileSrcs = new Set<string>();
    collectExplicitImages(tree, explicitKeys, explicitFileSrcs, seenExplicitFileSrcs);

    const seenLinkedKeys = new Set<string>();
    const emittedLinkedSrcs: string[] = [];

    const visitBlocks = (node: HastNodeLike): void => {
      if (node.type === 'element' && (node.tagName === 'p' || node.tagName === 'li')) {
        const linked = extractLinkedLocalImages(
          node,
          node.tagName === 'li',
          explicitKeys,
          explicitFileSrcs,
          seenLinkedKeys,
          emittedLinkedSrcs,
        );
        if (linked.length > 0) {
          node.data = { ...node.data, [LINKED_LOCAL_IMAGES_DATA_KEY]: linked };
        }
      }
      if (!node.children) return;
      for (const child of node.children) {
        visitBlocks(child);
      }
    };

    visitBlocks(tree);
  };
}

function getLinkedLocalImages(node: HastNodeLike | undefined): readonly LinkedLocalImage[] {
  const value = node?.data?.[LINKED_LOCAL_IMAGES_DATA_KEY];
  return Array.isArray(value) ? (value as readonly LinkedLocalImage[]) : EMPTY_LINKED_IMAGES;
}

function isDuplicateByResolvedPath(
  img: LinkedLocalImage,
  markdownImages: Readonly<Record<string, MarkdownImageEntry>>,
): boolean {
  const ownKeys = new Set<string>([normalizeLocalImagePath(img.path)]);
  const ownResolved = markdownImages[img.src]?.resolvedPath;
  if (ownResolved) ownKeys.add(normalizeLocalImagePath(ownResolved));

  for (const otherSrc of img.dedupeAgainstSrcs) {
    const otherEntry = markdownImages[otherSrc];
    if (otherEntry?.resolvedPath && ownKeys.has(normalizeLocalImagePath(otherEntry.resolvedPath))) {
      return true;
    }
    const otherParsed = parseMarkdownLink(otherSrc);
    if (otherParsed?.kind === 'file' && ownKeys.has(normalizeLocalImagePath(otherParsed.path))) {
      return true;
    }
  }
  return false;
}

const REMARK_PLUGINS = [remarkGfm];
const REHYPE_PLUGINS = [rehypeAnnotateLinkedLocalImages];

function useMarkdownImageEntry(src: string | undefined) {
  const key = src?.trim() ?? '';
  const inlineDataUrl = isSafeDataImageUrl(key) ? key : undefined;
  const entry = useView((s) => (key && !inlineDataUrl ? s.markdownImages[key] : undefined));

  // 新消息挂载或切换到新路径时：未缓存则加载，已缓存的本地图片做静默条件重验，避免覆盖写后仍展示旧图
  useEffect(() => {
    if (!key || inlineDataUrl) return;
    const current = getState().markdownImages[key];
    if (current === undefined) {
      requestMarkdownImage(key);
    } else {
      revalidateMarkdownImage(key);
    }
  }, [key, inlineDataUrl]);

  // 缓存被驱逐或切换工作区清空后自动补拉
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

  useEffect(() => {
    if (imageEntry?.status === 'error') {
      setLightboxOpen(false);
    }
  }, [imageEntry?.status]);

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
        else revalidateMarkdownImage(href);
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
  galleryItems,
  galleryIndex,
}: {
  src: string | undefined;
  alt?: string | undefined;
  mode?: 'explicit' | 'linked';
  filePath?: string | undefined;
  galleryItems?: readonly ImageLightboxItem[];
  galleryIndex?: number;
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
          onClick={() => {
            if (src) revalidateMarkdownImage(src);
            setLightboxOpen(true);
          }}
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
                {...(galleryItems && galleryItems.length > 1
                  ? { items: galleryItems, initialIndex: galleryIndex ?? 0 }
                  : {})}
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
  const markdownImages = useView((s) => s.markdownImages);
  const canOpenInIde = isIdeWebviewEnvironment();
  const visibleImages = useMemo(() => {
    const needsRuntimeCheck = images.some((img) => img.dedupeAgainstSrcs.length > 0);
    if (!needsRuntimeCheck) return images;
    return images.filter((img) => !isDuplicateByResolvedPath(img, markdownImages));
  }, [images, markdownImages]);

  const { galleryItems, indexByPath } = useMemo(() => {
    const items: ImageLightboxItem[] = [];
    const map = new Map<string, number>();
    for (const img of visibleImages) {
      const entry = markdownImages[img.src.trim()];
      if (entry?.status === 'loaded' && entry.dataUrl) {
        map.set(img.path, items.length);
        items.push({
          src: entry.dataUrl,
          label: img.label || basenameOfPath(img.path),
          ...(canOpenInIde
            ? { onOpenFile: () => postToHost({ type: 'openFile', payload: { path: img.path } }) }
            : {}),
        });
      }
    }
    return { galleryItems: items, indexByPath: map };
  }, [visibleImages, markdownImages, canOpenInIde]);

  if (visibleImages.length === 0) return null;
  return (
    <div className="md-linked-images my-2 flex flex-wrap items-start gap-2.5">
      {visibleImages.map((img) => {
        const gIdx = indexByPath.get(img.path);
        return (
          <MarkdownImage
            key={img.path}
            src={img.src}
            alt={img.label}
            filePath={img.path}
            mode="linked"
            {...(gIdx !== undefined && galleryItems.length > 1
              ? { galleryItems, galleryIndex: gIdx }
              : {})}
          />
        );
      })}
    </div>
  );
}

const components: Components = {
  a: (props: ComponentProps<'a'>) => <MarkdownLink {...props} />,
  p: ({ node, children }: ComponentProps<'p'> & ExtraProps) => {
    const hastNode = node as HastNodeLike | undefined;
    const linkedImages = getLinkedLocalImages(hastNode);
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
    const linkedImages = getLinkedLocalImages(hastNode);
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

  useEffect(() => {
    if (imageEntry?.status === 'error') {
      setImagePreviewOpen(false);
    }
  }, [imageEntry?.status]);

  const openImagePreview = (): void => {
    if (!imageEntry) requestMarkdownImage(file.path);
    else revalidateMarkdownImage(file.path);
    setImagePreviewOpen(true);
  };

  return (
    <span className="inline">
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
          className="ml-0.5 inline-flex size-4.5 align-middle items-center justify-center rounded-tight text-ink-3 transition-colors duration-100 hover:bg-hover-2 hover:text-accent-ink"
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
          className="ml-0.5 inline-flex size-4.5 align-middle items-center justify-center rounded-tight text-ink-3 transition-colors duration-100 hover:bg-hover-2 hover:text-accent-ink"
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

const LONG_MARKDOWN_SPLIT_THRESHOLD = 1_500;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})/u;
const REF_OR_FOOTNOTE_RE = /^(?:[ ]{0,3}\[[^\]]+\]:\s|\[\^[^\]]+\])/mu;
const LIST_MARKER_RE = /^[ ]{0,3}(?:[-*+]|\d+[.)])[ \t]+/u;
const TABLE_LINE_RE = /^[ ]{0,3}\|/u;
const BLOCKQUOTE_RE = /^[ ]{0,3}>/u;
const MD_LINK_DEST_RE = /(!?)\[[^\]]*\]\(\s*(?:<([^>\n]+)>|((?:[^\s()\n]|\([^()\n]*\))+))/gu;

function hasMultipleLocalImagesWithLink(text: string): boolean {
  if (!text.includes('](')) return false;
  let hasLocalImageLink = false;
  let localImageRefCount = 0;
  MD_LINK_DEST_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MD_LINK_DEST_RE.exec(text)) !== null) {
    const rawDest = match[2] ?? match[3] ?? '';
    const isImageEmbed = match[1] === '!';
    const safeUrl = transformMarkdownUrl(rawDest, isImageEmbed ? 'src' : 'href');
    if (!safeUrl) continue;
    const target = parseMarkdownLink(safeUrl);
    if (target?.kind === 'file' && isImageFilePath(target.path)) {
      localImageRefCount += 1;
      if (!isImageEmbed) hasLocalImageLink = true;
      if (hasLocalImageLink && localImageRefCount >= 2) return true;
    }
  }
  return false;
}

/**
 * 将 Markdown 文本拆分为稳定的顶层块：
 * - 仅在围栏代码块（``` / ~~~）外的空行处切分；
 * - 保留松散列表、缩进续行、列表内缩进围栏代码块、表格与引用块的完整性；
 * - 含引用式链接定义、脚注或跨块本地图片链接去重场景时回退单块渲染，保证跨块语义 100% 准确。
 */
export function splitMarkdownBlocks(text: string): readonly string[] {
  if (!text) return [];
  if (
    REF_OR_FOOTNOTE_RE.test(text) ||
    /\[\^[^\]]+\]/u.test(text) ||
    hasMultipleLocalImagesWithLink(text)
  ) {
    return [text];
  }

  const lines = text.split('\n');
  const blocks: string[] = [];
  let startLine = 0;
  let fenceChar: '`' | '~' | undefined;
  let fenceLen = 0;
  let blankRunStart = -1;
  let lastNonBlankLine = '';
  let inListBlock = false;

  const flush = (endLineExclusive: number) => {
    while (endLineExclusive > startLine && !lines[endLineExclusive - 1]?.trim()) {
      endLineExclusive -= 1;
    }
    if (endLineExclusive > startLine) {
      blocks.push(lines.slice(startLine, endLineExclusive).join('\n'));
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (fenceChar) {
      const trimmedStart = line.replace(/^[ ]{0,3}/u, '');
      let run = 0;
      while (run < trimmedStart.length && trimmedStart[run] === fenceChar) run += 1;
      if (run >= fenceLen && !trimmedStart.slice(run).trim()) {
        fenceChar = undefined;
        fenceLen = 0;
      }
      lastNonBlankLine = line;
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    const marker = fenceMatch?.[1];
    // CommonMark §4.5: 反引号围栏的 info string 不能包含反引号，避免行首 ```inline``` 误判为代码块
    const isValidFenceOpen =
      marker !== undefined &&
      (marker[0] !== '`' || !line.slice(fenceMatch![0].length).includes('`'));
    if (isValidFenceOpen) {
      if (blankRunStart !== -1) {
        const isIndented = /^(?: {2,}|\t)/u.test(line);
        if (!inListBlock || !isIndented) {
          flush(blankRunStart);
          startLine = i;
          inListBlock = false;
        }
        blankRunStart = -1;
      }
      fenceChar = marker[0] as '`' | '~';
      fenceLen = marker.length;
      lastNonBlankLine = line;
      continue;
    }

    if (!line.trim()) {
      if (blankRunStart === -1 && i > startLine) {
        blankRunStart = i;
      }
      continue;
    }

    if (blankRunStart !== -1) {
      const isIndentedContinuation = /^(?: {2,}|\t)/u.test(line);
      const isLooseListContinuation = inListBlock && LIST_MARKER_RE.test(line);
      const isBlockquoteContinuation =
        BLOCKQUOTE_RE.test(lastNonBlankLine) && BLOCKQUOTE_RE.test(line);
      const isTableContinuation = TABLE_LINE_RE.test(lastNonBlankLine) && TABLE_LINE_RE.test(line);
      if (
        !isIndentedContinuation &&
        !isLooseListContinuation &&
        !isBlockquoteContinuation &&
        !isTableContinuation
      ) {
        flush(blankRunStart);
        startLine = i;
        inListBlock = LIST_MARKER_RE.test(line);
      }
      blankRunStart = -1;
    } else if (LIST_MARKER_RE.test(line)) {
      inListBlock = true;
    }

    lastNonBlankLine = line;
  }

  flush(lines.length);
  return blocks.length > 0 ? blocks : [text];
}

const MarkdownBlock = memo(function MarkdownBlock({
  text,
  streaming,
}: {
  readonly text: string;
  readonly streaming: boolean;
}) {
  return (
    <MarkdownStreamingContext.Provider value={streaming}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        urlTransform={transformMarkdownUrl}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </MarkdownStreamingContext.Provider>
  );
});

export const Markdown = memo(function Markdown({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const wasSplitRef = useRef(false);
  const prevTextRef = useRef(text);
  if (text.length < prevTextRef.current.length && !prevTextRef.current.startsWith(text)) {
    wasSplitRef.current = false;
  }
  prevTextRef.current = text;

  const shouldSplit = streaming || text.length > LONG_MARKDOWN_SPLIT_THRESHOLD || wasSplitRef.current;
  const blocks = useMemo(() => (shouldSplit ? splitMarkdownBlocks(text) : [text]), [shouldSplit, text]);
  if (blocks.length > 1) {
    wasSplitRef.current = true;
  }

  const lastIndex = blocks.length - 1;
  return (
    <div className="markdown">
      {blocks.map((block, index) => (
        <MarkdownBlock
          key={index}
          text={block}
          streaming={streaming && index === lastIndex}
        />
      ))}
    </div>
  );
});
