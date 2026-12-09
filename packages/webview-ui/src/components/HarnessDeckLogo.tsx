/**
 * Halo 的品牌标志（双环星轨光环 C2，与 packages/extension/media/icon.png 及桌面端图标保持一致）。
 * 使用 `?inline` 静态打包为 data URI，在 VS Code / JetBrains / 桌面端严格离线 CSP 下均可直接渲染。
 */
import haloIcon from '../assets/halo-icon.png?inline';
import { cn } from '../lib/utils.ts';

export function HarnessDeckLogo({ className }: { readonly className?: string }) {
  return (
    <img
      src={haloIcon}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={cn('size-10 shrink-0 select-none object-contain', className)}
    />
  );
}
