/**
 * Halo Circle（团队协作圈）官方插件品牌标志（生图智能体渲染的 3D 双环星轨光环 + 三元协作节点 + 中心星芒）。
 * - `HaloCircleLogo`：市场卡片、详情弹窗与欢迎页使用的 128×128 透明圆角 PNG 品牌标志（`?inline` 静态打包，离线 CSP 友好）。
 * - `HaloCircleGlyph`：工作台侧栏与紧凑标签使用的单色 `currentColor` 极简品牌线性图标。
 */
import haloCircleIcon from '../assets/halo-circle-icon.png?inline';
import { cn } from '../lib/utils.ts';

export function HaloCircleLogo({ className }: { readonly className?: string }) {
  return (
    <img
      src={haloCircleIcon}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={cn('size-10 shrink-0 select-none object-contain', className)}
    />
  );
}

export function HaloCircleGlyph({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={cn('size-4 shrink-0', className)}
    >
      <ellipse
        cx="12"
        cy="12"
        rx="9.2"
        ry="5.2"
        transform="rotate(-32 12 12)"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeOpacity="0.9"
      />
      <ellipse
        cx="12"
        cy="12"
        rx="9.2"
        ry="5.2"
        transform="rotate(32 12 12)"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeOpacity="0.65"
      />
      <circle cx="12" cy="5.6" r="1.5" fill="currentColor" />
      <circle cx="6.8" cy="15.8" r="1.5" fill="currentColor" />
      <circle cx="17.2" cy="15.8" r="1.5" fill="currentColor" />
      <path
        d="M12 9.4 L12.7 11.3 L14.6 12 L12.7 12.7 L12 14.6 L11.3 12.7 L9.4 12 L11.3 11.3 Z"
        fill="currentColor"
      />
    </svg>
  );
}
