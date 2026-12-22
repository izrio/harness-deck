/**
 * 服务商厂商图标：
 * 直接使用各厂商官网离线品牌图标（火山方舟、智谱 GLM、阿里云百炼、Kimi、MiniMax、CLIProxyAPI、豆包等），
 * 自定义网关使用离线 Iconify Lucide 语义图标。
 */
import cliproxyapiLogo from '../../../assets/providers/cliproxyapi.png?inline';
import { detectModelVendor, ModelVendorLogo, type ModelVendor } from '../../ModelVendorLogo.tsx';
import { RouteIcon, SlidersIcon } from '../../icons.tsx';
import { cn } from '../../../lib/utils.ts';

const PRESET_VENDOR_HINT: Readonly<Record<string, ModelVendor>> = {
  'volcengine-coding': 'volcengine',
  'zhipu-coding': 'zhipu',
  'bailian-coding': 'aliyun',
  'kimi-coding': 'kimi',
  'minimax-coding': 'minimax',
};

/** 本身已带完整圆角底板的官方应用图标，直接铺满容器避免双层套框。 */
const FULL_BLEED_VENDORS = new Set<ModelVendor>(['zhipu', 'kimi', 'minimax', 'codebuddy']);

export function ProviderVendorIcon({
  presetId,
  name,
  defaultModel,
  size = 'md',
  className,
}: {
  readonly presetId?: string | undefined;
  readonly name?: string | undefined;
  readonly defaultModel?: string | undefined;
  readonly size?: 'xs' | 'sm' | 'md' | 'lg';
  readonly className?: string;
}) {
  const boxClass =
    size === 'xs'
      ? 'size-4 rounded-[4px]'
      : size === 'sm'
        ? 'size-6 rounded-md'
        : size === 'lg'
          ? 'size-9 rounded-xl'
          : 'size-7 rounded-lg';
  const iconClass =
    size === 'xs' ? 'size-3' : size === 'sm' ? 'size-3.5' : size === 'lg' ? 'size-4.5' : 'size-4';
  const brandIconClass =
    size === 'xs' ? 'size-3.5' : size === 'sm' ? 'size-[18px]' : size === 'lg' ? 'size-5.5' : 'size-5';

  if (presetId === 'cliproxyapi') {
    return (
      <span
        data-provider-icon="cliproxyapi"
        aria-hidden="true"
        className={cn(
          'inline-flex shrink-0 items-center justify-center overflow-hidden',
          boxClass,
          className,
        )}
      >
        <img src={cliproxyapiLogo} alt="" draggable={false} className="block size-full object-cover" />
      </span>
    );
  }

  if (presetId === 'magpie') {
    return (
      <span
        data-provider-icon="magpie"
        aria-hidden="true"
        className={cn(
          'inline-flex shrink-0 items-center justify-center bg-brand/15 text-brand',
          boxClass,
          className,
        )}
      >
        <RouteIcon className={iconClass} />
      </span>
    );
  }

  const presetHint = presetId ? PRESET_VENDOR_HINT[presetId] : undefined;
  const vendor = presetHint ?? detectModelVendor({ provider: name, model: defaultModel, name });

  if (vendor) {
    const fullBleed = FULL_BLEED_VENDORS.has(vendor);
    return (
      <span
        data-provider-icon={vendor}
        aria-hidden="true"
        className={cn(
          'inline-flex shrink-0 items-center justify-center overflow-hidden',
          !fullBleed && 'bg-canvas/85 text-ink dark:bg-page/60',
          boxClass,
          className,
        )}
      >
        <ModelVendorLogo
          vendor={vendor}
          className={fullBleed ? 'size-full rounded-none object-cover' : brandIconClass}
        />
      </span>
    );
  }

  return (
    <span
      data-provider-icon="custom"
      aria-hidden="true"
      className={cn(
        'inline-flex shrink-0 items-center justify-center bg-field/85 text-ink-2 dark:bg-page/60',
        boxClass,
        className,
      )}
    >
      <SlidersIcon className={iconClass} />
    </span>
  );
}
