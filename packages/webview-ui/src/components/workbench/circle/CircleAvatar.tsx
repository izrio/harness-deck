/**
 * 协作圈开源离线头像组件（基于 DiceBear v9，100% 本地生成 SVG Data URI，零外网请求，严格兼容 Webview CSP）：
 * - 支持 5 套精选高颜值画风：`micah`（现代插画人物）、`notionists`（Notion 手绘）、`dylan`（清新人物）、`bottts`（极简机器人）、`glass`（流体玻璃）
 * - 支持用户上传本地图片（离线 Canvas 裁切为 96×96 Data URL）
 * - 协议格式：`dicebear:<style>:<seed>` 或 `data:image/...;base64,...`（极简体积，全队一致还原）
 */
import { createAvatar, type Style } from '@dicebear/core';
import * as botttsNeutral from '@dicebear/bottts-neutral';
import * as dylan from '@dicebear/dylan';
import * as glass from '@dicebear/glass';
import * as micah from '@dicebear/micah';
import * as notionistsNeutral from '@dicebear/notionists-neutral';
import { cn } from '../../../lib/utils.ts';
import { HaloCircleLogo } from '../../HaloCircleLogo.tsx';

export type CircleDicebearStyleId = 'micah' | 'notionists' | 'dylan' | 'bottts' | 'glass';

export const CIRCLE_AVATAR_STYLES: readonly {
  readonly id: CircleDicebearStyleId;
  readonly labelKey:
    | 'circle.avatar.style.micah'
    | 'circle.avatar.style.notionists'
    | 'circle.avatar.style.dylan'
    | 'circle.avatar.style.bottts'
    | 'circle.avatar.style.glass';
}[] = [
  { id: 'micah', labelKey: 'circle.avatar.style.micah' },
  { id: 'notionists', labelKey: 'circle.avatar.style.notionists' },
  { id: 'dylan', labelKey: 'circle.avatar.style.dylan' },
  { id: 'bottts', labelKey: 'circle.avatar.style.bottts' },
  { id: 'glass', labelKey: 'circle.avatar.style.glass' },
];

const STYLE_MAP: Readonly<Record<CircleDicebearStyleId, Style<Record<string, unknown>>>> = {
  micah: micah as Style<Record<string, unknown>>,
  notionists: notionistsNeutral as Style<Record<string, unknown>>,
  dylan: dylan as Style<Record<string, unknown>>,
  bottts: botttsNeutral as Style<Record<string, unknown>>,
  glass: glass as Style<Record<string, unknown>>,
};

const SOFT_BACKGROUNDS = ['b6e3f4', 'c0aede', 'd1d4f9', 'ffd5dc', 'ffdfbf', 'c7f0db'];
const MAX_CACHE_ENTRIES = 300;
const avatarUriCache = new Map<string, string>();

export function buildDicebearAvatarId(style: CircleDicebearStyleId, seed: string): string {
  const cleanSeed = seed.trim() || 'halo';
  return `dicebear:${style}:${cleanSeed}`;
}

export function parseDicebearAvatarId(
  avatar: string | undefined,
): { readonly style: CircleDicebearStyleId; readonly seed: string } | undefined {
  if (!avatar?.startsWith('dicebear:')) return undefined;
  const [, rawStyle, ...rest] = avatar.split(':');
  const seed = rest.join(':').trim();
  if (!rawStyle || !Object.hasOwn(STYLE_MAP, rawStyle) || !seed) return undefined;
  return { style: rawStyle as CircleDicebearStyleId, seed };
}

export function renderDicebearDataUri(style: CircleDicebearStyleId, seed: string): string {
  const cacheKey = `${style}:${seed}`;
  const cached = avatarUriCache.get(cacheKey);
  if (cached) return cached;

  const styleModule = STYLE_MAP[style];
  const needsSoftBg = style === 'micah' || style === 'notionists' || style === 'dylan';
  const uri = createAvatar(styleModule, {
    seed,
    size: 96,
    ...(needsSoftBg ? { backgroundColor: SOFT_BACKGROUNDS } : {}),
  }).toDataUri();

  if (avatarUriCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = avatarUriCache.keys().next().value;
    if (firstKey) avatarUriCache.delete(firstKey);
  }
  avatarUriCache.set(cacheKey, uri);
  return uri;
}

export interface CircleAvatarProps {
  readonly name: string;
  readonly handle?: string;
  readonly avatar?: string;
  readonly kind?: 'human' | 'local_ai' | 'cloud_bot';
  readonly size?: 'xs' | 'sm' | 'md' | 'lg';
  readonly className?: string;
}

const SIZE_MAP: Readonly<Record<'xs' | 'sm' | 'md' | 'lg', string>> = {
  xs: 'size-5',
  sm: 'size-7',
  md: 'size-8',
  lg: 'size-12',
};

export function CircleAvatar({
  name,
  handle,
  avatar,
  kind = 'human',
  size = 'sm',
  className,
}: CircleAvatarProps) {
  const sizeClass = SIZE_MAP[size];

  if (kind === 'cloud_bot' && !avatar) {
    return <HaloCircleLogo className={cn(sizeClass, 'rounded-full', className)} />;
  }

  if (avatar && /^data:image\/(?:png|jpeg|webp|gif);base64,/iu.test(avatar)) {
    return (
      <img
        src={avatar}
        alt={name}
        draggable={false}
        data-testid="circle-avatar-image"
        className={cn(sizeClass, 'shrink-0 rounded-full object-cover ring-1 ring-inset ring-line/60', className)}
      />
    );
  }

  const parsed = parseDicebearAvatarId(avatar);
  const style: CircleDicebearStyleId = parsed?.style ?? (kind === 'local_ai' ? 'bottts' : 'micah');
  const seed = parsed?.seed ?? (handle || name || 'halo');
  const dataUri = renderDicebearDataUri(style, seed);

  return (
    <img
      src={dataUri}
      alt={name}
      draggable={false}
      data-testid="circle-avatar-dicebear"
      data-avatar-style={style}
      className={cn(sizeClass, 'shrink-0 rounded-full bg-field object-cover ring-1 ring-inset ring-line/55 dark:bg-surface', className)}
    />
  );
}

/** 将用户选择的本地图片离线居中裁切并压缩为 96×96 Data URL（供圈子离线同步渲染）。 */
export function compressImageFileToAvatarDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.onload = () => {
      const rawUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!rawUrl) {
        reject(new Error('Empty image data'));
        return;
      }
      const img = new Image();
      img.onerror = () => resolve(rawUrl.slice(0, 110_000));
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          const dim = 96;
          canvas.width = dim;
          canvas.height = dim;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(rawUrl);
            return;
          }
          const side = Math.min(img.width, img.height);
          const sx = Math.floor((img.width - side) / 2);
          const sy = Math.floor((img.height - side) / 2);
          ctx.drawImage(img, sx, sy, side, side, 0, 0, dim, dim);
          resolve(canvas.toDataURL('image/jpeg', 0.84));
        } catch {
          resolve(rawUrl);
        }
      };
      img.src = rawUrl;
    };
    reader.readAsDataURL(file);
  });
}
