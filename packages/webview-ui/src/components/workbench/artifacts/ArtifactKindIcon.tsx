import type { ReactNode } from 'react';
import type { ArtifactKind } from '@harness-deck/shared';
import { cn } from '../../../lib/utils.ts';
import {
  AppWindowIcon,
  LogIcon,
  PresentationIcon,
  ShapesIcon,
  TableIcon,
  type IconProps,
} from '../../icons.tsx';

export interface ArtifactKindMeta {
  readonly icon: (props: IconProps) => ReactNode;
  readonly iconClass: string;
  readonly tileClass: string;
}

/** 五种产物类型的图标与语义色（全部使用主题令牌，无硬编码色值）。 */
export const ARTIFACT_KIND_META: Record<ArtifactKind, ArtifactKindMeta> = {
  document: {
    icon: LogIcon,
    iconClass: 'text-accent-ink',
    tileClass: 'bg-accent-tint/55',
  },
  slides: {
    icon: PresentationIcon,
    iconClass: 'text-orange',
    tileClass: 'bg-orange-tint/65',
  },
  web: {
    icon: AppWindowIcon,
    iconClass: 'text-green',
    tileClass: 'bg-green-tint/55',
  },
  canvas: {
    icon: ShapesIcon,
    iconClass: 'text-accent-ink',
    tileClass: 'bg-field',
  },
  sheet: {
    icon: TableIcon,
    iconClass: 'text-ink-2',
    tileClass: 'bg-field',
  },
};

export function ArtifactKindIcon({
  kind,
  className,
}: {
  readonly kind: ArtifactKind;
  readonly className?: string;
}) {
  const meta = ARTIFACT_KIND_META[kind];
  const Icon = meta.icon;
  return <Icon className={cn('size-4 shrink-0', meta.iconClass, className)} />;
}

/** 仅渲染类型图形、颜色继承父级 currentColor（供 Kettu 风格类型色块使用）。 */
export function ArtifactKindGlyph({
  kind,
  className,
}: {
  readonly kind: ArtifactKind;
  readonly className?: string;
}) {
  const meta = ARTIFACT_KIND_META[kind];
  const Icon = meta.icon;
  return <Icon className={cn('shrink-0', className)} />;
}
