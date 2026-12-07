import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

/**
 * 注册 `beautifului-foundation.css` 中的自定义字阶、圆角、阴影与控件高度工具类，
 * 避免 `tailwind-merge` 把 `text-body` / `text-heading` 等误判为文字颜色类并与 `text-ink` 互相覆盖。
 */
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ['3xs', '2xs', 'label', 'micro', 'caption', 'body-sm', 'body', 'heading-sm', 'heading', 'title', 'display'],
      radius: ['tight', 'chip', 'control', 'card', 'window'],
      shadow: ['hairline', 'btn', 'inset-field', 'card', 'raised', 'overlay', 'composer'],
    },
    classGroups: {
      h: [{ h: ['ctl-xs', 'ctl-sm', 'ctl-default', 'ctl-lg', 'row'] }],
      'min-h': [{ 'min-h': ['row'] }],
      size: [{ size: ['ctl-xs', 'ctl-sm', 'ctl-default', 'ctl-lg'] }],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
