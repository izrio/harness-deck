/**
 * 输入框图片粘贴与拖拽公共工具：
 * 供主会话 `Composer` 与「新增任务」弹窗 `TaskCreateDialog` 共享，
 * 保证图片类型/大小/数量校验、base64 读取与本地预览缓存行为一致。
 */
import type { PromptImage } from '@harness-deck/shared';
import { IMAGE_MEDIA_TYPES, MAX_IMAGES, type ImageMediaType } from '@harness-deck/shared/limits';
import type { Translate } from '../i18n.ts';
import { registerLocalImage, showToast } from '../store.ts';

export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

let imageCounter = 0;
export const nextImageId = (): string => `${Date.now().toString(36)}-${(++imageCounter).toString(36)}`;

export function readImageFile(file: File): Promise<{ readonly data: string; readonly dataUrl: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result);
      resolve({ dataUrl, data: dataUrl.slice(dataUrl.indexOf(',') + 1) });
    };
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

/** 从 `DataTransferItemList` 或 `FileList` 提取图片文件。 */
export function extractImageFiles(list: DataTransferItemList | FileList | null | undefined): File[] {
  if (!list || list.length === 0) return [];
  if (list[0] instanceof File) {
    return [...(list as FileList)].filter((f) => f.type.startsWith('image/'));
  }
  return [...(list as DataTransferItemList)]
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

/** 从粘贴事件 `clipboardData` 中提取图片（兼容 `items` 截图与 `files` 文件粘贴）。 */
export function extractPastedImages(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) return [];
  const fromItems = extractImageFiles(clipboardData.items);
  if (fromItems.length > 0) return fromItems;
  return extractImageFiles(clipboardData.files);
}

/** 校验并读取一批图片文件为 `PromptImage[]`，同时注册本地缩略图预览并在超限时弹出提示。 */
export async function preparePromptImages(
  files: readonly File[],
  existingCount: number,
  t: Translate,
): Promise<PromptImage[]> {
  let room = MAX_IMAGES - existingCount;
  const added: PromptImage[] = [];
  for (const file of files) {
    if (!(IMAGE_MEDIA_TYPES as readonly string[]).includes(file.type)) {
      showToast('error', t('image.unsupported', file.type || file.name));
      continue;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      showToast('error', t('image.tooLarge', file.name || t('image.label'), MAX_IMAGE_BYTES / 1024 / 1024));
      continue;
    }
    if (room <= 0) {
      showToast('error', t('image.tooMany', MAX_IMAGES));
      break;
    }
    try {
      const { data, dataUrl } = await readImageFile(file);
      const localId = nextImageId();
      registerLocalImage(localId, dataUrl);
      const name = file.name && file.name !== 'image.png' ? file.name : undefined;
      added.push({ localId, mediaType: file.type as ImageMediaType, data, ...(name ? { name } : {}) });
      room--;
    } catch {
      showToast('error', t('image.failed'));
    }
  }
  return added;
}
