/**
 * 会话图片查看器纯数学缩放与平移工具：
 * - 支持以光标 / 双指中点为锚点的等比缩放（focal-point zoom）
 * - 支持移动端双指捏合缩放 + 同步平移（无漂移、无跳变）
 * - 支持桌面端鼠标滚轮与触控板捏合（ctrlKey + wheel）的平滑指数缩放
 * - 支持旋转后包围盒边界裁剪，并在 JSDOM 零布局环境下优雅降级
 */

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface ImageTransform {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
}

export const IMAGE_ZOOM_MIN = 0.25;
export const IMAGE_ZOOM_MAX = 8;
export const IMAGE_ZOOM_DEFAULT = 1;
export const IMAGE_ZOOM_DOUBLE_TAP = 2.5;

export const IMAGE_ZOOM_STOPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8] as const;

export const INITIAL_IMAGE_TRANSFORM: ImageTransform = {
  scale: IMAGE_ZOOM_DEFAULT,
  x: 0,
  y: 0,
  rotation: 0,
};

export function clampScale(
  scale: number,
  min = IMAGE_ZOOM_MIN,
  max = IMAGE_ZOOM_MAX,
): number {
  if (!Number.isFinite(scale)) return IMAGE_ZOOM_DEFAULT;
  const clamped = Math.max(min, Math.min(max, scale));
  return Math.round(clamped * 1000) / 1000;
}

export function normalizeRotation(deg: number): number {
  const mod = ((Math.round(deg) % 360) + 360) % 360;
  return mod;
}

export function isRotatedQuarterTurn(rotation: number): boolean {
  const norm = normalizeRotation(rotation);
  return norm === 90 || norm === 270;
}

/**
 * 计算允许的平移范围：
 * - 缩放 <= 1 时自动居中回零（避免缩小时图片偏移到角落）；
 * - 缩放 > 1 且能测得真实容器与图片尺寸时，限制图片边缘不脱离视口；
 * - 若测试环境（如 JSDOM）容器或图片尺寸为 0，则保留当前偏移便于单测验证拖拽行为。
 */
export function clampPan(
  pan: Point,
  scale: number,
  stageSize: Size,
  contentSize: Size,
  rotation = 0,
): Point {
  if (scale <= 1.001) {
    return { x: 0, y: 0 };
  }
  const hasMetrics =
    stageSize.width > 0 &&
    stageSize.height > 0 &&
    contentSize.width > 0 &&
    contentSize.height > 0;
  if (!hasMetrics) {
    return {
      x: Math.round(pan.x * 100) / 100,
      y: Math.round(pan.y * 100) / 100,
    };
  }

  const rotated = isRotatedQuarterTurn(rotation);
  const effectiveWidth = (rotated ? contentSize.height : contentSize.width) * scale;
  const effectiveHeight = (rotated ? contentSize.width : contentSize.height) * scale;

  const maxX = Math.max(0, (effectiveWidth - stageSize.width) / 2);
  const maxY = Math.max(0, (effectiveHeight - stageSize.height) / 2);

  const clampedX = Math.max(-maxX, Math.min(maxX, pan.x));
  const clampedY = Math.max(-maxY, Math.min(maxY, pan.y));
  return {
    x: Math.round(clampedX * 100) / 100,
    y: Math.round(clampedY * 100) / 100,
  };
}

/**
 * 以相对舞台中心的焦点偏移 `focalOffset` 为锚点缩放到 `targetScale`，
 * 保持光标或双击位置下的图像像素点不动。
 */
export function zoomAtPoint(
  current: ImageTransform,
  targetScale: number,
  focalOffset: Point,
  stageSize: Size,
  contentSize: Size,
): ImageTransform {
  const nextScale = clampScale(targetScale);
  if (Math.abs(nextScale - current.scale) < 0.0005) {
    return current;
  }
  const ratio = nextScale / current.scale;
  const rawPan: Point = {
    x: focalOffset.x - (focalOffset.x - current.x) * ratio,
    y: focalOffset.y - (focalOffset.y - current.y) * ratio,
  };
  const nextPan = clampPan(rawPan, nextScale, stageSize, contentSize, current.rotation);
  return {
    ...current,
    scale: nextScale,
    x: nextPan.x,
    y: nextPan.y,
  };
}

/**
 * 双指捏合缩放 + 同步平移：
 * 基于捏合起始状态（startState, startMidpoint, startDistance）与当前双指位置计算新的缩放和平移，
 * 避免累计浮点误差导致的漂移。
 */
export function pinchTransform(
  startState: ImageTransform,
  startMidpointOffset: Point,
  currentMidpointOffset: Point,
  startDistance: number,
  currentDistance: number,
  stageSize: Size,
  contentSize: Size,
): ImageTransform {
  const safeStartDist = Math.max(startDistance, 1);
  const safeCurrentDist = Math.max(currentDistance, 1);
  const rawScale = startState.scale * (safeCurrentDist / safeStartDist);
  const nextScale = clampScale(rawScale);
  const ratio = nextScale / startState.scale;
  const rawPan: Point = {
    x: currentMidpointOffset.x - (startMidpointOffset.x - startState.x) * ratio,
    y: currentMidpointOffset.y - (startMidpointOffset.y - startState.y) * ratio,
  };
  const nextPan = clampPan(rawPan, nextScale, stageSize, contentSize, startState.rotation);
  return {
    ...startState,
    scale: nextScale,
    x: nextPan.x,
    y: nextPan.y,
  };
}

/**
 * 将桌面端鼠标滚轮 / 触控板捏合（ctrlKey）deltaY 转换为平滑的指数缩放倍率。
 * - deltaY < 0（向上滚 / 张开手指）返回 > 1（放大）
 * - deltaY > 0（向下滚 / 捏合手指）返回 < 1（缩小）
 */
export function wheelScaleFactor(deltaY: number, deltaMode = 0, ctrlKey = false): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 1;
  let normalized = deltaY;
  if (deltaMode === 1) normalized *= 16; // DOM_DELTA_LINE
  else if (deltaMode === 2) normalized *= 400; // DOM_DELTA_PAGE
  const clampedDelta = Math.max(-240, Math.min(240, normalized));
  const sensitivity = ctrlKey ? 0.008 : 0.0022;
  return Math.exp(-clampedDelta * sensitivity);
}

/** 按人类友好的缩放档位步进放大或缩小（用于按钮与键盘 +/-）。 */
export function stepZoomScale(currentScale: number, direction: 'in' | 'out'): number {
  const eps = 0.015;
  if (direction === 'in') {
    for (const stop of IMAGE_ZOOM_STOPS) {
      if (stop > currentScale + eps) return stop;
    }
    return IMAGE_ZOOM_MAX;
  }
  for (let i = IMAGE_ZOOM_STOPS.length - 1; i >= 0; i--) {
    const stop = IMAGE_ZOOM_STOPS[i]!;
    if (stop < currentScale - eps) return stop;
  }
  return IMAGE_ZOOM_MIN;
}

export function touchDistance(p1: Point, p2: Point): number {
  return Math.hypot(p2.x - p1.x, p2.y - p1.y);
}

export function touchMidpoint(p1: Point, p2: Point): Point {
  return {
    x: (p1.x + p2.x) / 2,
    y: (p1.y + p2.y) / 2,
  };
}

/** 计算将图片放大至 1:1 原始像素所需的缩放倍率（若原图不大于当前显示尺寸则返回 undefined）。 */
export function computeActualSizeScale(
  naturalSize: Size | undefined,
  renderedBaseSize: Size | undefined,
): number | undefined {
  if (!naturalSize || !renderedBaseSize) return undefined;
  if (
    naturalSize.width <= 0 ||
    naturalSize.height <= 0 ||
    renderedBaseSize.width <= 0 ||
    renderedBaseSize.height <= 0
  ) {
    return undefined;
  }
  const scaleX = naturalSize.width / renderedBaseSize.width;
  const scaleY = naturalSize.height / renderedBaseSize.height;
  const actual = Math.max(scaleX, scaleY);
  if (actual <= 1.08) return undefined;
  return clampScale(actual);
}
