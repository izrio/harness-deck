import type {
  BrowserElementAnnotation,
  DiffRef,
  PaneSessionSnapshot,
  SplitLayoutKind,
  TabsState,
} from '@harness-deck/shared';
import { postToHost } from '../../vscode.ts';
import { getState, nextToastId, set } from '../core.ts';
import type { MarkdownImageEntry } from '../types.ts';
import { restoreBrowserAnnotations } from './browserAnnotations.ts';

/** 图片在缓存里的键。 */
export function imageKey(image: { readonly attachmentId?: string; readonly localId?: string }): string | undefined {
  return image.attachmentId ?? (image.localId ? `local:${image.localId}` : undefined);
}

/** 记下本地图片（粘贴或拖进来的），发送中的回显用它显示。 */
export function registerLocalImage(localId: string, dataUrl: string): void {
  set({ images: { ...getState().images, [`local:${localId}`]: dataUrl } });
}

/** 向 Host 读取 dsh 保存的图片；已经在读或读过时不重复请求。 */
export function requestImage(attachmentId: string): void {
  const state = getState();
  if (state.images[attachmentId] !== undefined) return;
  set({ images: { ...state.images, [attachmentId]: 'loading' } });
  postToHost({ type: 'loadImage', payload: { attachmentId } });
}

const MAX_MARKDOWN_IMAGE_CACHE = 48;

export function trimMarkdownImageCache(
  cache: Readonly<Record<string, MarkdownImageEntry>>,
): Readonly<Record<string, MarkdownImageEntry>> {
  const keys = Object.keys(cache);
  if (keys.length <= MAX_MARKDOWN_IMAGE_CACHE) return cache;
  const next: Record<string, MarkdownImageEntry> = {};
  for (const key of keys.slice(keys.length - MAX_MARKDOWN_IMAGE_CACHE)) {
    next[key] = cache[key]!;
  }
  return next;
}

/** 向 Host 读取会话 Markdown 引用的图片；已在加载或已缓存时不重复请求，`force` 用于失败后手动重试。 */
export function requestMarkdownImage(src: string, force = false): void {
  const state = getState();
  const key = src.trim();
  if (!key) return;
  if (!force && state.markdownImages[key] !== undefined) return;
  set({
    markdownImages: trimMarkdownImageCache({
      ...state.markdownImages,
      [key]: { status: 'loading' },
    }),
  });
  postToHost({ type: 'loadMarkdownImage', payload: { src: key } });
}

export function dismissToast(id: number): void {
  set({ toasts: getState().toasts.filter((toast) => toast.id !== id) });
}

export function pushLocalToast(level: 'info' | 'error', text: string): void {
  const toast = { id: nextToastId(), level, text };
  set({ toasts: [...getState().toasts, toast].slice(-3) });
  // 普通提示自动消失；错误留着，直到用户关掉（最多同时 3 条，新的把旧的顶掉）
  if (level !== 'error') setTimeout(() => dismissToast(toast.id), 4_000);
}

/** Webview 自己发出的提示（例如粘贴的图片不能用）。 */
export function showToast(level: 'info' | 'error', text: string): void {
  pushLocalToast(level, text);
}

let diffToken = 0;
/** 超过这个时间 Host 还没回复，就不再显示加载中（Host 那边仍会打开）。 */
const DIFF_SPINNER_LIMIT_MS = 20_000;

export function diffKey(ref: DiffRef): string {
  return JSON.stringify(ref);
}

/** 打开 Diff：对应的行显示加载中，直到 Host 打开（或放弃）。 */
export function openDiff(ref: DiffRef, post: (token: number) => void): void {
  const token = ++diffToken;
  set({ openingDiff: { token, key: diffKey(ref) } });
  post(token);
  setTimeout(() => {
    if (getState().openingDiff?.token === token) set({ openingDiff: undefined });
  }, DIFF_SPINNER_LIMIT_MS);
}

export function reconcileSplitState(
  tabs: TabsState,
  layout: SplitLayoutKind,
  prevSlots: readonly string[],
  prevSnapshots: Readonly<Record<string, PaneSessionSnapshot>>,
): {
  readonly splitSlotKeys: readonly string[];
  readonly paneSnapshots: Readonly<Record<string, PaneSessionSnapshot>>;
} {
  const validKeys = new Set(tabs.items.map((t) => t.key));
  const nextSnapshots: Record<string, PaneSessionSnapshot> = {};
  for (const [k, snap] of Object.entries(prevSnapshots)) {
    if (validKeys.has(k)) nextSnapshots[k] = snap;
  }
  if (layout === 'single') {
    return { splitSlotKeys: prevSlots, paneSnapshots: nextSnapshots };
  }
  const neededSecondary = layout === 'cols-2' || layout === 'rows-2' ? 1 : layout === 'grid-3' ? 2 : 3;
  const activeKey = tabs.active;
  const nextSlots: string[] = [];
  for (const k of prevSlots) {
    if (k !== activeKey && validKeys.has(k) && !nextSlots.includes(k)) {
      nextSlots.push(k);
    }
    if (nextSlots.length >= neededSecondary) break;
  }
  for (const tab of tabs.items) {
    if (nextSlots.length >= neededSecondary) break;
    if (tab.key !== activeKey && !nextSlots.includes(tab.key)) {
      nextSlots.push(tab.key);
    }
  }
  return { splitSlotKeys: nextSlots, paneSnapshots: nextSnapshots };
}

export function setSplitLayout(layout: SplitLayoutKind): void {
  const state = getState();
  const neededSecondary =
    layout === 'single' ? 0 : layout === 'cols-2' || layout === 'rows-2' ? 1 : layout === 'grid-3' ? 2 : 3;
  const activeKey = state.tabs.active;
  const others = state.tabs.items.map((t) => t.key).filter((k) => k !== activeKey);
  const nextSlots: string[] = [];
  for (const prevKey of state.splitSlotKeys) {
    if (prevKey !== activeKey && others.includes(prevKey) && !nextSlots.includes(prevKey)) {
      nextSlots.push(prevKey);
    }
    if (nextSlots.length >= neededSecondary) break;
  }
  for (const candidate of others) {
    if (nextSlots.length >= neededSecondary) break;
    if (!nextSlots.includes(candidate)) nextSlots.push(candidate);
  }
  set({ splitLayout: layout, splitSlotKeys: nextSlots });
  postToHost({ type: 'setSplitTabs', payload: { tabKeys: layout === 'single' ? [] : nextSlots } });
}

export function setSplitSlotTab(slotIndex: number, tabKey: string): void {
  const state = getState();
  const next = [...state.splitSlotKeys];
  while (next.length <= slotIndex) next.push('');
  next[slotIndex] = tabKey;
  const cleaned = next.filter((k) => k.length > 0);
  set({ splitSlotKeys: cleaned });
  postToHost({ type: 'setSplitTabs', payload: { tabKeys: state.splitLayout === 'single' ? [] : cleaned } });
}

export function closeSplitPane(slotIndex: number): void {
  const next = getState().splitSlotKeys.filter((_, i) => i !== slotIndex);
  const nextLayout: SplitLayoutKind =
    next.length === 0 ? 'single' : next.length === 1 ? 'cols-2' : next.length === 2 ? 'grid-3' : 'grid-4';
  set({ splitLayout: nextLayout, splitSlotKeys: next });
  postToHost({ type: 'setSplitTabs', payload: { tabKeys: nextLayout === 'single' ? [] : next } });
}

export function requestPrefill(
  text: string,
  mode: 'replace' | 'restore' | 'append' = 'replace',
  annotations?: readonly BrowserElementAnnotation[],
  options?: { readonly afterTabChange?: string },
): void {
  if (annotations && annotations.length > 0) {
    restoreBrowserAnnotations(annotations);
  }
  set({
    prefill: {
      text,
      n: getState().prefill.n + 1,
      mode,
      ...(options?.afterTabChange ? { afterTabChange: options.afterTabChange } : {}),
    },
  });
}

export function setFocusedSubSessionId(id?: string): void {
  set({ focusedSubSessionId: id });
}
