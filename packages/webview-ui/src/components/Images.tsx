/**
 * 消息里的图片（Beautiful UI 缩略图卡片、多图画廊与 Portal 大图灯箱）：
 * - 桌面端支持鼠标滚轮 / 触控板双指捏合（ctrlKey + wheel）以光标为锚点平滑缩放、拖拽平移、双击缩放与快捷键
 * - 移动端支持双指捏合缩放 + 同步平移、单指拖拽平移、双击放大还原与多图左右滑动切换
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type { ImageView } from '@harness-deck/shared';
import { imageKey, requestImage, useView } from '../store.ts';
import { cn } from '../lib/utils.ts';
import {
  IMAGE_ZOOM_DOUBLE_TAP,
  IMAGE_ZOOM_MAX,
  IMAGE_ZOOM_MIN,
  INITIAL_IMAGE_TRANSFORM,
  clampPan,
  computeActualSizeScale,
  normalizeRotation,
  pinchTransform,
  stepZoomScale,
  touchDistance,
  touchMidpoint,
  wheelScaleFactor,
  zoomAtPoint,
  type ImageTransform,
  type Point,
  type Size,
} from '../lib/imageZoom.ts';
import { Button } from '@/components/ui/button';
import { ValuePill } from './beautifului/index.ts';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  DownloadIcon,
  ErrorIcon,
  ExternalLinkIcon,
  ImageIcon,
  MaximizeIcon,
  MinimizeIcon,
  RotateCcwIcon,
  RotateCwIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from './icons.tsx';
import { useT } from '../i18n.ts';

export interface ImageLightboxItem {
  readonly src: string;
  readonly label: string;
  readonly onOpenFile?: () => void;
}

export interface ImageLightboxProps {
  readonly src: string;
  readonly label: string;
  readonly onClose: () => void;
  readonly onOpenFile?: () => void;
  /** 可选多图画廊列表；传入后支持左右切换、方向键与移动端左右滑动切图。 */
  readonly items?: readonly ImageLightboxItem[];
  readonly initialIndex?: number;
}

const DOUBLE_TAP_WINDOW_MS = 300;
const DOUBLE_TAP_MAX_DIST = 32;
const SWIPE_MIN_DISTANCE = 56;
const DRAG_CLICK_THRESHOLD = 5;

function inferDownloadFilename(src: string, label: string): string {
  const cleaned = label.trim().replace(/[\\/:*?"<>|]+/gu, '_') || 'image';
  if (/\.[a-z0-9]{2,6}$/iu.test(cleaned)) return cleaned;
  const mimeMatch = /^data:image\/([a-z0-9+.-]+);/iu.exec(src);
  if (mimeMatch?.[1]) {
    const raw = mimeMatch[1].toLowerCase();
    const ext = raw === 'jpeg' ? 'jpg' : raw === 'svg+xml' ? 'svg' : raw;
    return `${cleaned}.${ext}`;
  }
  return `${cleaned}.png`;
}

function triggerImageDownload(src: string, label: string): void {
  if (typeof document === 'undefined') return;
  try {
    const anchor = document.createElement('a');
    anchor.href = src;
    anchor.download = inferDownloadFilename(src, label);
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } catch {
    // 测试环境或受限 Webview 中静默降级
  }
}

function useImageSrc(image: ImageView): string | undefined {
  const key = imageKey(image);
  const value = useView((s) => (key ? s.images[key] : undefined));
  useEffect(() => {
    if (image.attachmentId && value === undefined) requestImage(image.attachmentId);
  }, [image.attachmentId, value]);
  return value === 'loading' ? undefined : value;
}

export function ImageThumb({
  image,
  onRemove,
  onOpen,
  size = 'normal',
}: {
  image: ImageView;
  onRemove?: () => void;
  /** 可选外部打开回调（例如由多图画廊容器接管灯箱打开）。 */
  onOpen?: (src: string, label: string) => void;
  size?: 'normal' | 'small';
}) {
  const t = useT();
  const src = useImageSrc(image);
  const [open, setOpen] = useState(false);
  const label = image.name ?? t('image.label');
  return (
    <span className="relative inline-flex shrink-0">
      <button
        type="button"
        className={cn(
          'flex cursor-zoom-in items-center justify-center overflow-hidden bg-field p-0 shadow-card transition-[transform,box-shadow] duration-150 hover:shadow-[0_0_0_1px_var(--accent)]',
          size === 'small' ? 'size-14 rounded-control' : 'h-[90px] w-[120px] rounded-card',
        )}
        onClick={() => {
          if (!src || src === 'error') return;
          if (onOpen) onOpen(src, label);
          else setOpen(true);
        }}
        title={label}
        aria-label={t('image.view', label)}
      >
        {src === 'error' ? (
          <span className="inline-flex text-red" title={t('image.failed')}>
            <ErrorIcon className="size-4" />
          </span>
        ) : src ? (
          <img src={src} alt={label} className="size-full object-cover" />
        ) : (
          <span className="inline-flex text-ink-3" style={{ animation: 'pulse 1.6s ease-in-out infinite' }}>
            <ImageIcon className="size-4" />
          </span>
        )}
      </button>
      {onRemove ? (
        <button
          type="button"
          className="absolute -top-1.5 -right-1.5 inline-flex size-4.5 items-center justify-center rounded-full bg-surface text-ink shadow-btn transition-colors duration-100 hover:bg-red hover:text-brand-foreground"
          onClick={onRemove}
          aria-label={t('image.remove', label)}
          title={t('image.remove', label)}
        >
          <CloseIcon className="size-2.5" />
        </button>
      ) : null}
      {!onOpen && open && src && src !== 'error' && typeof document !== 'undefined'
        ? createPortal(<ImageLightbox src={src} label={label} onClose={() => setOpen(false)} />, document.body)
        : null}
    </span>
  );
}

/** 会话消息中的多图缩略图组：点击任意缩略图可打开支持左右切换的灯箱画廊。 */
export function ImageThumbGroup({
  images,
  size = 'normal',
  onRemove,
  className,
  testId,
}: {
  readonly images: readonly ImageView[];
  readonly size?: 'normal' | 'small';
  readonly onRemove?: (image: ImageView, index: number) => void;
  readonly className?: string;
  readonly testId?: string;
}) {
  const t = useT();
  const allImages = useView((s) => s.images);
  const [openedIndex, setOpenedIndex] = useState<number | null>(null);

  const galleryItems = useMemo(() => {
    const resolved: Array<{ readonly index: number; readonly item: ImageLightboxItem }> = [];
    for (let i = 0; i < images.length; i++) {
      const img = images[i]!;
      const key = imageKey(img);
      const src = key ? allImages[key] : undefined;
      if (src && src !== 'loading' && src !== 'error') {
        resolved.push({
          index: i,
          item: { src, label: img.name ?? t('image.label') },
        });
      }
    }
    return resolved;
  }, [images, allImages, t]);

  const activeGalleryPos =
    openedIndex === null ? -1 : galleryItems.findIndex((entry) => entry.index === openedIndex);
  const currentEntry = activeGalleryPos >= 0 ? galleryItems[activeGalleryPos] : undefined;

  return (
    <>
      <div className={className} data-testid={testId}>
        {images.map((image, index) => (
          <ImageThumb
            key={image.attachmentId ?? image.localId ?? index}
            image={image}
            size={size}
            onOpen={() => setOpenedIndex(index)}
            {...(onRemove ? { onRemove: () => onRemove(image, index) } : {})}
          />
        ))}
      </div>
      {currentEntry && typeof document !== 'undefined'
        ? createPortal(
            <ImageLightbox
              src={currentEntry.item.src}
              label={currentEntry.item.label}
              items={galleryItems.map((entry) => entry.item)}
              initialIndex={activeGalleryPos}
              onClose={() => setOpenedIndex(null)}
            />,
            document.body,
          )
        : null}
    </>
  );
}

interface PinchBaseline {
  readonly startDistance: number;
  readonly startMidpointOffset: Point;
  readonly startTransform: ImageTransform;
}

interface SingleTouchSession {
  readonly startX: number;
  readonly startY: number;
  lastX: number;
  lastY: number;
  readonly startPan: Point;
  readonly startedOnImage: boolean;
  moved: boolean;
}

interface MouseDragSession {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startPan: Point;
  moved: boolean;
}

export function ImageLightbox({
  src,
  label,
  onClose,
  onOpenFile,
  items,
  initialIndex = 0,
}: ImageLightboxProps) {
  const t = useT();
  const isMobileRemote = useView((s) => s.clientSurface === 'mobile-web');

  const gallery = useMemo<readonly ImageLightboxItem[]>(() => {
    if (items && items.length > 0) return items;
    return [{ src, label, ...(onOpenFile ? { onOpenFile } : {}) }];
  }, [items, src, label, onOpenFile]);

  const clampedInitial = Math.max(0, Math.min(gallery.length - 1, initialIndex));
  const [activeIndex, setActiveIndex] = useState(clampedInitial);

  useEffect(() => {
    setActiveIndex(Math.max(0, Math.min(gallery.length - 1, initialIndex)));
  }, [initialIndex, gallery.length]);

  const activeItem = gallery[activeIndex] ?? gallery[0] ?? { src, label, onOpenFile };
  const hasMultiple = gallery.length > 1;
  const hasPrev = hasMultiple && activeIndex > 0;
  const hasNext = hasMultiple && activeIndex < gallery.length - 1;

  const [transform, setTransformState] = useState<ImageTransform>(INITIAL_IMAGE_TRANSFORM);
  const transformRef = useRef<ImageTransform>(INITIAL_IMAGE_TRANSFORM);
  const [interacting, setInteracting] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [naturalSize, setNaturalSize] = useState<Size | undefined>(undefined);
  const [renderedBaseSize, setRenderedBaseSize] = useState<Size | undefined>(undefined);

  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const wheelEndTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const touchActiveRef = useRef(false);
  const touchResetTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pinchBaselineRef = useRef<PinchBaseline | null>(null);
  const singleTouchRef = useRef<SingleTouchSession | null>(null);
  const gestureHadPinchRef = useRef(false);
  const lastTapRef = useRef<{ readonly x: number; readonly y: number; readonly time: number } | null>(null);
  const mouseDragRef = useRef<MouseDragSession | null>(null);
  const activePointersRef = useRef<Map<number, Point>>(new Map());
  const pointerPinchRef = useRef<PinchBaseline | null>(null);
  const suppressBackdropClickRef = useRef(false);

  const commitTransform = useCallback((next: ImageTransform) => {
    transformRef.current = next;
    setTransformState(next);
  }, []);

  const resetTransform = useCallback(() => {
    commitTransform(INITIAL_IMAGE_TRANSFORM);
  }, [commitTransform]);

  // 切换图片时重置缩放、平移、旋转与尺寸信息
  useEffect(() => {
    resetTransform();
    setNaturalSize(undefined);
    setRenderedBaseSize(undefined);
    setInteracting(false);
    setDragging(false);
  }, [activeItem.src, resetTransform]);

  // 打开灯箱期间锁定背景滚动，关闭时恢复
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  useEffect(() => {
    return () => {
      clearTimeout(wheelEndTimerRef.current);
      clearTimeout(touchResetTimerRef.current);
    };
  }, []);

  const getStageMetrics = useCallback((): {
    readonly stageRect: DOMRect | null;
    readonly stageSize: Size;
    readonly contentSize: Size;
  } => {
    const stageEl = stageRef.current;
    const imgEl = imgRef.current;
    const stageRect = stageEl ? stageEl.getBoundingClientRect() : null;
    const stageSize: Size = stageRect
      ? { width: stageRect.width, height: stageRect.height }
      : { width: 0, height: 0 };
    const contentSize: Size = imgEl
      ? { width: imgEl.offsetWidth, height: imgEl.offsetHeight }
      : { width: 0, height: 0 };
    return { stageRect, stageSize, contentSize };
  }, []);

  const clientToFocalOffset = useCallback((clientX: number, clientY: number, stageRect: DOMRect | null): Point => {
    if (!stageRect || stageRect.width <= 0 || stageRect.height <= 0) {
      return { x: 0, y: 0 };
    }
    return {
      x: clientX - (stageRect.left + stageRect.width / 2),
      y: clientY - (stageRect.top + stageRect.height / 2),
    };
  }, []);

  const goPrev = useCallback(() => {
    setActiveIndex((idx) => (idx > 0 ? idx - 1 : idx));
  }, []);

  const goNext = useCallback(() => {
    setActiveIndex((idx) => (idx < gallery.length - 1 ? idx + 1 : idx));
  }, [gallery.length]);

  const zoomStep = useCallback(
    (direction: 'in' | 'out') => {
      const { stageSize, contentSize } = getStageMetrics();
      const targetScale = stepZoomScale(transformRef.current.scale, direction);
      setInteracting(false);
      commitTransform(
        zoomAtPoint(transformRef.current, targetScale, { x: 0, y: 0 }, stageSize, contentSize),
      );
    },
    [commitTransform, getStageMetrics],
  );

  const rotateClockwise = useCallback(() => {
    const { stageSize, contentSize } = getStageMetrics();
    const cur = transformRef.current;
    const nextRotation = normalizeRotation(cur.rotation + 90);
    const nextPan = clampPan({ x: cur.x, y: cur.y }, cur.scale, stageSize, contentSize, nextRotation);
    setInteracting(false);
    commitTransform({
      ...cur,
      rotation: nextRotation,
      x: nextPan.x,
      y: nextPan.y,
    });
  }, [commitTransform, getStageMetrics]);

  const toggleZoomAtClientPoint = useCallback(
    (clientX: number, clientY: number) => {
      const { stageRect, stageSize, contentSize } = getStageMetrics();
      const cur = transformRef.current;
      setInteracting(false);
      if (cur.scale > 1.05 || Math.abs(cur.x) > 1 || Math.abs(cur.y) > 1) {
        commitTransform({ ...cur, scale: 1, x: 0, y: 0 });
        return;
      }
      const focal = clientToFocalOffset(clientX, clientY, stageRect);
      commitTransform(zoomAtPoint(cur, IMAGE_ZOOM_DOUBLE_TAP, focal, stageSize, contentSize));
    },
    [clientToFocalOffset, commitTransform, getStageMetrics],
  );

  const actualSizeScale = useMemo(
    () => computeActualSizeScale(naturalSize, renderedBaseSize),
    [naturalSize, renderedBaseSize],
  );
  const isAtActualSize =
    actualSizeScale !== undefined && Math.abs(transform.scale - actualSizeScale) < 0.05;

  const toggleActualSize = useCallback(() => {
    if (actualSizeScale === undefined) return;
    const { stageSize, contentSize } = getStageMetrics();
    setInteracting(false);
    if (isAtActualSize) {
      commitTransform({ ...transformRef.current, scale: 1, x: 0, y: 0 });
    } else {
      commitTransform(
        zoomAtPoint(transformRef.current, actualSizeScale, { x: 0, y: 0 }, stageSize, contentSize),
      );
    }
  }, [actualSizeScale, commitTransform, getStageMetrics, isAtActualSize]);

  // 键盘快捷键：Esc 关闭，+/- 缩放，0 重置，R 旋转，←/→ 切图
  useEffect(() => {
    closeRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        zoomStep('in');
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        zoomStep('out');
      } else if (event.key === '0') {
        event.preventDefault();
        setInteracting(false);
        resetTransform();
      } else if (event.key === 'r' || event.key === 'R') {
        event.preventDefault();
        rotateClockwise();
      } else if (event.key === 'ArrowLeft' && hasPrev) {
        event.preventDefault();
        goPrev();
      } else if (event.key === 'ArrowRight' && hasNext) {
        event.preventDefault();
        goNext();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, zoomStep, resetTransform, rotateClockwise, hasPrev, hasNext, goPrev, goNext]);

  // 原生非被动事件：桌面端滚轮/触控板缩放 + 移动端双指捏合缩放、同步平移、单指拖拽、双击放大与多图滑动切换
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;

    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      event.preventDefault();
      event.stopPropagation();

      const factor = wheelScaleFactor(event.deltaY, event.deltaMode, event.ctrlKey);
      const { stageRect, stageSize, contentSize } = getStageMetrics();
      const focal = clientToFocalOffset(event.clientX, event.clientY, stageRect);
      setInteracting(true);
      clearTimeout(wheelEndTimerRef.current);
      wheelEndTimerRef.current = setTimeout(() => setInteracting(false), 140);

      const next = zoomAtPoint(
        transformRef.current,
        transformRef.current.scale * factor,
        focal,
        stageSize,
        contentSize,
      );
      commitTransform(next);
    };

    const startPinchFromTouches = (touches: TouchList) => {
      if (touches.length < 2) return;
      const p1: Point = { x: touches[0]!.clientX, y: touches[0]!.clientY };
      const p2: Point = { x: touches[1]!.clientX, y: touches[1]!.clientY };
      const mid = touchMidpoint(p1, p2);
      const { stageRect } = getStageMetrics();
      pinchBaselineRef.current = {
        startDistance: Math.max(touchDistance(p1, p2), 1),
        startMidpointOffset: clientToFocalOffset(mid.x, mid.y, stageRect),
        startTransform: transformRef.current,
      };
      singleTouchRef.current = null;
      gestureHadPinchRef.current = true;
      suppressBackdropClickRef.current = true;
      setInteracting(true);
      setDragging(false);
    };

    const handleTouchStart = (event: TouchEvent) => {
      clearTimeout(touchResetTimerRef.current);
      touchActiveRef.current = true;

      if (event.touches.length >= 2) {
        event.preventDefault();
        startPinchFromTouches(event.touches);
        return;
      }

      if (event.touches.length === 1) {
        const touch = event.touches[0]!;
        const startedOnImage = event.target === imgRef.current;
        if (transformRef.current.scale > 1.01) {
          event.preventDefault();
        }
        singleTouchRef.current = {
          startX: touch.clientX,
          startY: touch.clientY,
          lastX: touch.clientX,
          lastY: touch.clientY,
          startPan: { x: transformRef.current.x, y: transformRef.current.y },
          startedOnImage,
          moved: false,
        };
      }
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (event.touches.length >= 2) {
        event.preventDefault();
        if (!pinchBaselineRef.current) {
          startPinchFromTouches(event.touches);
        }
        const baseline = pinchBaselineRef.current;
        if (!baseline) return;
        const p1: Point = { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY };
        const p2: Point = { x: event.touches[1]!.clientX, y: event.touches[1]!.clientY };
        const dist = touchDistance(p1, p2);
        const mid = touchMidpoint(p1, p2);
        const { stageRect, stageSize, contentSize } = getStageMetrics();
        const currentMidOffset = clientToFocalOffset(mid.x, mid.y, stageRect);
        const next = pinchTransform(
          baseline.startTransform,
          baseline.startMidpointOffset,
          currentMidOffset,
          baseline.startDistance,
          dist,
          stageSize,
          contentSize,
        );
        commitTransform(next);
        return;
      }

      if (event.touches.length === 1 && singleTouchRef.current) {
        const touch = event.touches[0]!;
        const session = singleTouchRef.current;
        session.lastX = touch.clientX;
        session.lastY = touch.clientY;
        const dx = touch.clientX - session.startX;
        const dy = touch.clientY - session.startY;
        if (!session.moved && Math.hypot(dx, dy) > DRAG_CLICK_THRESHOLD) {
          session.moved = true;
          suppressBackdropClickRef.current = true;
        }
        if (transformRef.current.scale > 1.01) {
          event.preventDefault();
          setInteracting(true);
          setDragging(true);
          const { stageSize, contentSize } = getStageMetrics();
          const cur = transformRef.current;
          const nextPan = clampPan(
            { x: session.startPan.x + dx, y: session.startPan.y + dy },
            cur.scale,
            stageSize,
            contentSize,
            cur.rotation,
          );
          commitTransform({ ...cur, x: nextPan.x, y: nextPan.y });
        } else if (session.moved && hasMultiple) {
          event.preventDefault();
        }
      }
    };

    const handleTouchEnd = (event: TouchEvent) => {
      if (event.touches.length >= 2) {
        startPinchFromTouches(event.touches);
        return;
      }

      if (event.touches.length === 1) {
        // 双指抬起一根手指后，平滑过渡到单指拖拽，不发生跳变
        pinchBaselineRef.current = null;
        const touch = event.touches[0]!;
        singleTouchRef.current = {
          startX: touch.clientX,
          startY: touch.clientY,
          lastX: touch.clientX,
          lastY: touch.clientY,
          startPan: { x: transformRef.current.x, y: transformRef.current.y },
          startedOnImage: true,
          moved: true,
        };
        return;
      }

      // 全部手指已离开屏幕
      const session = singleTouchRef.current;
      const hadPinch = gestureHadPinchRef.current;
      pinchBaselineRef.current = null;
      singleTouchRef.current = null;
      gestureHadPinchRef.current = false;
      setInteracting(false);
      setDragging(false);

      if (!hadPinch && session) {
        const dx = session.lastX - session.startX;
        const dy = session.lastY - session.startY;
        if (!session.moved && session.startedOnImage) {
          const now = Date.now();
          const prevTap = lastTapRef.current;
          if (
            prevTap &&
            now - prevTap.time <= DOUBLE_TAP_WINDOW_MS &&
            Math.hypot(session.startX - prevTap.x, session.startY - prevTap.y) <= DOUBLE_TAP_MAX_DIST
          ) {
            event.preventDefault();
            lastTapRef.current = null;
            suppressBackdropClickRef.current = true;
            toggleZoomAtClientPoint(session.startX, session.startY);
          } else {
            lastTapRef.current = { x: session.startX, y: session.startY, time: now };
          }
        } else if (
          session.moved &&
          transformRef.current.scale <= 1.01 &&
          hasMultiple &&
          Math.abs(dx) >= SWIPE_MIN_DISTANCE &&
          Math.abs(dx) > Math.abs(dy) * 1.4
        ) {
          if (dx < 0 && hasNext) goNext();
          else if (dx > 0 && hasPrev) goPrev();
        }
      }

      touchResetTimerRef.current = setTimeout(() => {
        touchActiveRef.current = false;
      }, 60);
    };

    const handleGesturePrevent = (event: Event) => {
      event.preventDefault();
    };

    stageEl.addEventListener('wheel', handleWheel, { passive: false });
    stageEl.addEventListener('touchstart', handleTouchStart, { passive: false });
    stageEl.addEventListener('touchmove', handleTouchMove, { passive: false });
    stageEl.addEventListener('touchend', handleTouchEnd, { passive: false });
    stageEl.addEventListener('touchcancel', handleTouchEnd, { passive: false });
    stageEl.addEventListener('gesturestart', handleGesturePrevent, { passive: false });
    stageEl.addEventListener('gesturechange', handleGesturePrevent, { passive: false });

    return () => {
      stageEl.removeEventListener('wheel', handleWheel);
      stageEl.removeEventListener('touchstart', handleTouchStart);
      stageEl.removeEventListener('touchmove', handleTouchMove);
      stageEl.removeEventListener('touchend', handleTouchEnd);
      stageEl.removeEventListener('touchcancel', handleTouchEnd);
      stageEl.removeEventListener('gesturestart', handleGesturePrevent);
      stageEl.removeEventListener('gesturechange', handleGesturePrevent);
    };
  }, [
    clientToFocalOffset,
    commitTransform,
    getStageMetrics,
    goNext,
    goPrev,
    hasMultiple,
    hasNext,
    hasPrev,
    toggleZoomAtClientPoint,
  ]);

  // 桌面端鼠标拖拽平移 + 纯 PointerEvent 环境下的多指捏合兜底
  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch' && touchActiveRef.current) return;

    if (event.pointerType === 'touch') {
      activePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      event.currentTarget.setPointerCapture?.(event.pointerId);
      if (activePointersRef.current.size === 2) {
        const [p1, p2] = Array.from(activePointersRef.current.values()) as [Point, Point];
        const mid = touchMidpoint(p1, p2);
        const { stageRect } = getStageMetrics();
        pointerPinchRef.current = {
          startDistance: Math.max(touchDistance(p1, p2), 1),
          startMidpointOffset: clientToFocalOffset(mid.x, mid.y, stageRect),
          startTransform: transformRef.current,
        };
        mouseDragRef.current = null;
        suppressBackdropClickRef.current = true;
        setInteracting(true);
        setDragging(false);
        return;
      }
      if (activePointersRef.current.size === 1 && transformRef.current.scale > 1.01) {
        mouseDragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          startPan: { x: transformRef.current.x, y: transformRef.current.y },
          moved: false,
        };
        setInteracting(true);
        setDragging(true);
      }
      return;
    }

    if (event.button !== 0) return;
    if (transformRef.current.scale <= 1.01) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    mouseDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startPan: { x: transformRef.current.x, y: transformRef.current.y },
      moved: false,
    };
    setInteracting(true);
    setDragging(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch' && touchActiveRef.current) return;

    if (event.pointerType === 'touch' && activePointersRef.current.has(event.pointerId)) {
      activePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (activePointersRef.current.size === 2 && pointerPinchRef.current) {
        const [p1, p2] = Array.from(activePointersRef.current.values()) as [Point, Point];
        const dist = touchDistance(p1, p2);
        const mid = touchMidpoint(p1, p2);
        const { stageRect, stageSize, contentSize } = getStageMetrics();
        const next = pinchTransform(
          pointerPinchRef.current.startTransform,
          pointerPinchRef.current.startMidpointOffset,
          clientToFocalOffset(mid.x, mid.y, stageRect),
          pointerPinchRef.current.startDistance,
          dist,
          stageSize,
          contentSize,
        );
        commitTransform(next);
        return;
      }
    }

    const drag = mouseDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > DRAG_CLICK_THRESHOLD) {
      drag.moved = true;
      suppressBackdropClickRef.current = true;
    }
    const { stageSize, contentSize } = getStageMetrics();
    const cur = transformRef.current;
    const nextPan = clampPan(
      { x: drag.startPan.x + dx, y: drag.startPan.y + dy },
      cur.scale,
      stageSize,
      contentSize,
      cur.rotation,
    );
    commitTransform({ ...cur, x: nextPan.x, y: nextPan.y });
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch' && touchActiveRef.current) return;

    if (event.pointerType === 'touch') {
      activePointersRef.current.delete(event.pointerId);
      if (activePointersRef.current.size < 2) {
        pointerPinchRef.current = null;
      }
    }

    if (mouseDragRef.current?.pointerId === event.pointerId) {
      mouseDragRef.current = null;
    }

    if (activePointersRef.current.size === 0 && !mouseDragRef.current) {
      setInteracting(false);
      setDragging(false);
    }
  };

  const handleStageClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (suppressBackdropClickRef.current) {
      suppressBackdropClickRef.current = false;
      return;
    }
    if (event.target === imgRef.current) return;
    onClose();
  };

  const handleImageDoubleClick = (event: ReactMouseEvent<HTMLImageElement>) => {
    event.stopPropagation();
    toggleZoomAtClientPoint(event.clientX, event.clientY);
  };

  const zoomPercent = Math.round(transform.scale * 100);
  const isPannable = transform.scale > 1.01;
  const isTransformed =
    Math.abs(transform.scale - 1) > 0.005 ||
    Math.abs(transform.x) > 0.5 ||
    Math.abs(transform.y) > 0.5 ||
    transform.rotation !== 0;

  return (
    <div
      className="lightbox animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-label={activeItem.label}
      data-testid="image-lightbox"
    >
      {/* 顶部悬浮信息与操作栏 */}
      <div className="lightbox__topbar" onClick={(e) => e.stopPropagation()}>
        <div className="lightbox__pill min-w-0 max-w-[min(60vw,420px)] px-3 py-1.5 text-caption">
          <ImageIcon className="size-3.5 shrink-0 text-ink-3" />
          <span className="truncate font-medium text-ink" title={activeItem.label}>
            {activeItem.label}
          </span>
          {hasMultiple ? (
            <ValuePill className="shrink-0 tabular-nums" data-testid="lightbox-counter">
              {t('image.counter', activeIndex + 1, gallery.length)}
            </ValuePill>
          ) : null}
          {naturalSize ? (
            <ValuePill className="hidden shrink-0 tabular-nums sm:inline-flex" data-testid="lightbox-dimensions">
              {naturalSize.width} × {naturalSize.height}
            </ValuePill>
          ) : null}
        </div>

        <div className="lightbox__pill shrink-0 p-1">
          {activeItem.onOpenFile ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t('file.open', activeItem.label)}
              title={t('file.open', activeItem.label)}
              data-testid="lightbox-open-file"
              onClick={() => {
                activeItem.onOpenFile?.();
                onClose();
              }}
            >
              <ExternalLinkIcon className="size-3.5" />
              <span className="hidden sm:inline">{t('markdown.imageOpenFile')}</span>
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('image.download')}
            title={t('image.download')}
            data-testid="lightbox-download"
            onClick={() => triggerImageDownload(activeItem.src, activeItem.label)}
          >
            <DownloadIcon className="size-3.5" />
          </Button>
          <Button
            ref={closeRef}
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('common.close')}
            title={t('common.close')}
            data-testid="lightbox-close"
            onClick={onClose}
          >
            <CloseIcon className="size-4" />
          </Button>
        </div>
      </div>

      {/* 中央交互舞台（桌面滚轮缩放、拖拽平移；移动双指捏合缩放、拖拽平移、双击放大） */}
      <div
        ref={stageRef}
        className="lightbox__stage"
        data-testid="lightbox-stage"
        data-pannable={isPannable ? 'true' : undefined}
        data-dragging={dragging ? 'true' : undefined}
        data-interacting={interacting ? 'true' : undefined}
        onClick={handleStageClick}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
      >
        <img
          ref={imgRef}
          src={activeItem.src}
          alt={activeItem.label}
          draggable={false}
          data-testid="lightbox-image"
          className="lightbox__img"
          style={{
            transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale}) rotate(${transform.rotation}deg)`,
          }}
          onLoad={(event) => {
            const el = event.currentTarget;
            if (el.naturalWidth > 0 && el.naturalHeight > 0) {
              setNaturalSize({ width: el.naturalWidth, height: el.naturalHeight });
            }
            if (el.offsetWidth > 0 && el.offsetHeight > 0) {
              setRenderedBaseSize({ width: el.offsetWidth, height: el.offsetHeight });
            }
          }}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={handleImageDoubleClick}
        />
      </div>

      {/* 多图画廊左右切换浮钮 */}
      {hasMultiple ? (
        <>
          <div
            className="lightbox__pill lightbox__nav-btn left-3 p-1"
            onClick={(e) => e.stopPropagation()}
          >
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={!hasPrev}
              aria-label={t('image.prev')}
              title={t('image.prev')}
              data-testid="lightbox-prev"
              onClick={goPrev}
            >
              <ChevronLeftIcon className="size-4" />
            </Button>
          </div>
          <div
            className="lightbox__pill lightbox__nav-btn right-3 p-1"
            onClick={(e) => e.stopPropagation()}
          >
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={!hasNext}
              aria-label={t('image.next')}
              title={t('image.next')}
              data-testid="lightbox-next"
              onClick={goNext}
            >
              <ChevronRightIcon className="size-4" />
            </Button>
          </div>
        </>
      ) : null}

      {/* 底部悬浮缩放控制坞 */}
      <div className="lightbox__dock-wrap" onClick={(e) => e.stopPropagation()}>
        <div className="lightbox__pill p-1" role="toolbar" aria-label={t('image.label')}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={transform.scale <= IMAGE_ZOOM_MIN + 0.005}
            aria-label={t('image.zoomOut')}
            title={t('image.zoomOut')}
            data-testid="lightbox-zoom-out"
            onClick={() => zoomStep('out')}
          >
            <ZoomOutIcon className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-w-[54px] font-mono tabular-nums"
            aria-label={t('image.zoomReset')}
            title={t('image.zoomReset')}
            data-testid="lightbox-zoom-reset"
            onClick={() => {
              setInteracting(false);
              resetTransform();
            }}
          >
            {zoomPercent}%
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={transform.scale >= IMAGE_ZOOM_MAX - 0.005}
            aria-label={t('image.zoomIn')}
            title={t('image.zoomIn')}
            data-testid="lightbox-zoom-in"
            onClick={() => zoomStep('in')}
          >
            <ZoomInIcon className="size-3.5" />
          </Button>

          {actualSizeScale !== undefined ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={isAtActualSize ? t('image.fitToScreen') : t('image.actualSize')}
              title={isAtActualSize ? t('image.fitToScreen') : t('image.actualSize')}
              data-testid="lightbox-actual-size"
              onClick={toggleActualSize}
            >
              {isAtActualSize ? (
                <MinimizeIcon className="size-3.5" />
              ) : (
                <MaximizeIcon className="size-3.5" />
              )}
            </Button>
          ) : null}

          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('image.rotate')}
            title={t('image.rotate')}
            data-testid="lightbox-rotate"
            onClick={rotateClockwise}
          >
            <RotateCwIcon className="size-3.5" />
          </Button>

          {isTransformed ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('image.zoomReset')}
              title={t('image.zoomReset')}
              data-testid="lightbox-reset-all"
              onClick={() => {
                setInteracting(false);
                resetTransform();
              }}
            >
              <RotateCcwIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>
        <span className="lightbox__pill hidden px-2.5 py-0.5 text-[11px] text-ink-3 sm:inline-flex">
          {isMobileRemote ? t('image.zoomHintMobile') : t('image.zoomHintDesktop')}
        </span>
      </div>
    </div>
  );
}
