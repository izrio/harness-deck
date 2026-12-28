import type {
  BrowserElementAnnotation,
  ChatCommand,
  DiffRef,
  PaneSessionSnapshot,
  SplitLayoutKind,
  SplitPaneKind,
  SplitSlotDescriptor,
  TabsState,
} from '@harness-deck/shared';
import { postToHost } from '../../vscode.ts';
import {
  clearMarkdownImageRevalidation,
  getState,
  isMarkdownImageRevalidating,
  markMarkdownImageRevalidating,
  nextToastId,
  set,
} from '../core.ts';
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

/** 判断 Markdown 图片地址是否指向本地文件（非 data: / http(s):），仅本地文件需要磁盘更新重验。 */
export function isLocalMarkdownImageSrc(src: string): boolean {
  const trimmed = src.trim();
  if (!trimmed) return false;
  return !/^(?:data:|https?:\/\/)/iu.test(trimmed);
}

/** 向 Host 读取会话 Markdown 引用的图片；已在加载或已缓存时不重复请求，`force` 用于失败后手动重试。 */
export function requestMarkdownImage(src: string, force = false): void {
  const state = getState();
  const key = src.trim();
  if (!key) return;
  if (!force && state.markdownImages[key] !== undefined) return;
  clearMarkdownImageRevalidation(key);
  set({
    markdownImages: trimMarkdownImageCache({
      ...state.markdownImages,
      [key]: { status: 'loading' },
    }),
  });
  postToHost({ type: 'loadMarkdownImage', payload: { src: key } });
}

/**
 * 对已缓存的本地 Markdown 图片做静默条件重验（stale-while-revalidate）：
 * - 不将状态重置为 loading，避免闪烁；
 * - 携带上次加载的版本指纹 `ifVersion`，磁盘未变更时 Host 跳过传输 base64；
 * - 磁盘被覆盖修改时无缝刷新为最新图片。
 */
export function revalidateMarkdownImage(src: string): void {
  const key = src.trim();
  if (!key || !isLocalMarkdownImageSrc(key)) return;
  const entry = getState().markdownImages[key];
  if (entry === undefined) {
    requestMarkdownImage(key);
    return;
  }
  if (entry.status === 'loading' || isMarkdownImageRevalidating(key)) return;
  markMarkdownImageRevalidating(key);
  postToHost({
    type: 'loadMarkdownImage',
    payload: {
      src: key,
      ...(entry.status === 'loaded' && entry.version ? { ifVersion: entry.version } : {}),
    },
  });
}

function normalizePathSlashes(raw: string): string {
  let value = raw.trim();
  if (/^file:\/\//iu.test(value)) {
    value = value.replace(/^file:\/\//iu, '');
    if (/^\/[a-z]:\//iu.test(value)) value = value.slice(1);
    try {
      value = decodeURIComponent(value);
    } catch {
      // keep raw
    }
  }
  return value.replace(/\\/gu, '/').replace(/\/+$/u, '');
}

function matchesChangedWorkspaceDir(
  candidatePath: string,
  changedDirs: readonly string[],
  workspacePath?: string,
): boolean {
  if (changedDirs.length === 0) return true;
  const normalizedPath = normalizePathSlashes(candidatePath);
  const lastSlash = normalizedPath.lastIndexOf('/');
  const parentDir = lastSlash > 0 ? normalizedPath.slice(0, lastSlash) : '';
  const workspaceRoot = workspacePath ? normalizePathSlashes(workspacePath) : '';

  let relDir: string | undefined;
  if (workspaceRoot) {
    const lowerParent = parentDir.toLowerCase();
    const lowerRoot = workspaceRoot.toLowerCase();
    if (lowerParent === lowerRoot) {
      relDir = '';
    } else if (lowerParent.startsWith(`${lowerRoot}/`)) {
      relDir = parentDir.slice(workspaceRoot.length + 1);
    }
  }
  if (relDir === undefined && !parentDir.startsWith('/') && !/^[a-z]:\//iu.test(parentDir)) {
    relDir = parentDir.replace(/^\.\//u, '');
  }

  for (const rawDir of changedDirs) {
    const dir = rawDir.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/\/+$/u, '');
    if (relDir !== undefined) {
      if (dir === '' && relDir === '') return true;
      if (dir !== '' && (relDir === dir || relDir.startsWith(`${dir}/`))) return true;
      continue;
    }
    if (dir === '') return true;
    if (parentDir === dir || parentDir.endsWith(`/${dir}`) || parentDir.includes(`/${dir}/`)) return true;
  }
  return false;
}

/** 当工作区文件变动时，自动重验受影响目录中已缓存的本地 Markdown 图片。 */
export function revalidateMarkdownImagesForDirs(
  dirs: readonly string[],
  workspacePath?: string,
): void {
  const cached = getState().markdownImages;
  for (const [src, entry] of Object.entries(cached)) {
    if (!isLocalMarkdownImageSrc(src) || entry.status === 'loading') continue;
    const candidate = entry.resolvedPath ?? src;
    if (matchesChangedWorkspaceDir(candidate, dirs, workspacePath)) {
      revalidateMarkdownImage(src);
    }
  }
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
  prevSlots: readonly SplitSlotDescriptor[],
  prevSnapshots: Readonly<Record<string, PaneSessionSnapshot>>,
): {
  readonly splitSlots: readonly SplitSlotDescriptor[];
  readonly splitSlotKeys: readonly string[];
  readonly paneSnapshots: Readonly<Record<string, PaneSessionSnapshot>>;
} {
  const validKeys = new Set(tabs.items.map((t) => t.key));
  const nextSnapshots: Record<string, PaneSessionSnapshot> = {};
  for (const [k, snap] of Object.entries(prevSnapshots)) {
    if (validKeys.has(k)) nextSnapshots[k] = snap;
  }
  if (layout === 'single') {
    return {
      splitSlots: prevSlots,
      splitSlotKeys: extractChatSlotKeys(prevSlots),
      paneSnapshots: nextSnapshots,
    };
  }
  const neededSecondary = secondaryCountForLayout(layout);
  const activeKey = tabs.active;
  const nextSlots: SplitSlotDescriptor[] = [];
  const usedChatKeys = new Set<string>();
  for (const slot of prevSlots) {
    if (nextSlots.length >= neededSecondary) break;
    if (slot.kind !== 'chat') {
      nextSlots.push(slot);
    } else if (slot.tabKey !== activeKey && validKeys.has(slot.tabKey) && !usedChatKeys.has(slot.tabKey)) {
      usedChatKeys.add(slot.tabKey);
      nextSlots.push(slot);
    }
  }
  for (const tab of tabs.items) {
    if (nextSlots.length >= neededSecondary) break;
    if (tab.key !== activeKey && !usedChatKeys.has(tab.key)) {
      usedChatKeys.add(tab.key);
      nextSlots.push({ kind: 'chat', tabKey: tab.key });
    }
  }
  return {
    splitSlots: nextSlots,
    splitSlotKeys: extractChatSlotKeys(nextSlots),
    paneSnapshots: nextSnapshots,
  };
}

function secondaryCountForLayout(layout: SplitLayoutKind): number {
  return layout === 'single' ? 0 : layout === 'cols-2' || layout === 'rows-2' ? 1 : layout === 'grid-3' ? 2 : 3;
}

function layoutForSecondaryCount(count: number): SplitLayoutKind {
  return count <= 0 ? 'single' : count === 1 ? 'cols-2' : count === 2 ? 'grid-3' : 'grid-4';
}

function normalizeSlotDescriptors(
  prevSlots: readonly SplitSlotDescriptor[],
  prevKeys: readonly string[],
): SplitSlotDescriptor[] {
  const len = Math.max(prevSlots.length, prevKeys.length);
  const out: SplitSlotDescriptor[] = [];
  for (let i = 0; i < len; i += 1) {
    const slot = prevSlots[i];
    if (slot) {
      out.push(slot);
    } else if (prevKeys[i] !== undefined) {
      out.push({ kind: 'chat', tabKey: prevKeys[i]! });
    }
  }
  return out;
}

function extractChatSlotKeys(slots: readonly SplitSlotDescriptor[]): string[] {
  return slots.map((slot) => (slot.kind === 'chat' ? slot.tabKey : ''));
}

function syncChatTabKeysForHost(layout: SplitLayoutKind, slots: readonly SplitSlotDescriptor[]): void {
  const chatKeys =
    layout === 'single'
      ? []
      : slots
          .filter((s): s is Extract<SplitSlotDescriptor, { kind: 'chat' }> => s.kind === 'chat' && s.tabKey.length > 0)
          .map((s) => s.tabKey);
  postToHost({ type: 'setSplitTabs', payload: { tabKeys: chatKeys } });
}

export function setSplitLayout(layout: SplitLayoutKind): void {
  const state = getState();
  const neededSecondary = secondaryCountForLayout(layout);
  if (neededSecondary === 0) {
    set({ splitLayout: layout, splitSlotKeys: [], splitSlots: [] });
    postToHost({ type: 'setSplitTabs', payload: { tabKeys: [] } });
    return;
  }
  const activeKey = state.tabs.active;
  const others = state.tabs.items.map((t) => t.key).filter((k) => k !== activeKey);
  const existingSlots = normalizeSlotDescriptors(state.splitSlots, state.splitSlotKeys);
  const nextSlots: SplitSlotDescriptor[] = [];
  const usedChatKeys = new Set<string>();

  for (const prev of existingSlots) {
    if (nextSlots.length >= neededSecondary) break;
    if (prev.kind !== 'chat') {
      nextSlots.push(prev);
    } else if (prev.tabKey !== activeKey && others.includes(prev.tabKey) && !usedChatKeys.has(prev.tabKey)) {
      usedChatKeys.add(prev.tabKey);
      nextSlots.push(prev);
    }
  }
  for (const candidate of others) {
    if (nextSlots.length >= neededSecondary) break;
    if (!usedChatKeys.has(candidate)) {
      usedChatKeys.add(candidate);
      nextSlots.push({ kind: 'chat', tabKey: candidate });
    }
  }
  const nextSlotKeys = extractChatSlotKeys(nextSlots);
  set({ splitLayout: layout, splitSlotKeys: nextSlotKeys, splitSlots: nextSlots });
  syncChatTabKeysForHost(layout, nextSlots);
}

export function setSplitSlotTab(slotIndex: number, tabKey: string): void {
  const state = getState();
  const slots = normalizeSlotDescriptors(state.splitSlots, state.splitSlotKeys);
  while (slots.length <= slotIndex) slots.push({ kind: 'chat', tabKey: '' });
  slots[slotIndex] = { kind: 'chat', tabKey };
  const hasNonChat = slots.some((s) => s.kind !== 'chat');
  const nextSlots = hasNonChat
    ? slots
    : slots.filter((s) => s.kind !== 'chat' || s.tabKey.length > 0);
  const nextSlotKeys = extractChatSlotKeys(nextSlots);
  set({ splitSlots: nextSlots, splitSlotKeys: nextSlotKeys });
  syncChatTabKeysForHost(state.splitLayout, nextSlots);
}

export function setSplitSlotKind(slotIndex: number, kind: SplitPaneKind, target?: string): void {
  const state = getState();
  const slots = normalizeSlotDescriptors(state.splitSlots, state.splitSlotKeys);
  while (slots.length <= slotIndex) slots.push({ kind: 'chat', tabKey: '' });
  const prev = slots[slotIndex];

  let nextSlot: SplitSlotDescriptor;
  if (kind === 'chat') {
    let tabKey = target;
    if (tabKey === undefined) {
      if (prev?.kind === 'chat' && prev.tabKey.length > 0) {
        tabKey = prev.tabKey;
      } else {
        const usedKeys = new Set(
          slots
            .filter((s, i): s is Extract<SplitSlotDescriptor, { kind: 'chat' }> => i !== slotIndex && s.kind === 'chat' && s.tabKey.length > 0)
            .map((s) => s.tabKey),
        );
        tabKey =
          state.tabs.items.find((tab) => tab.key !== state.tabs.active && !usedKeys.has(tab.key))?.key ?? '';
      }
    }
    nextSlot = { kind: 'chat', tabKey };
  } else if (kind === 'diff') {
    const path = target ?? state.diffContent?.path;
    nextSlot = path ? { kind: 'diff', path } : { kind: 'diff' };
  } else if (kind === 'terminal') {
    const terminalId = target ?? state.terminal.activeId ?? state.terminal.sessions[0]?.id;
    nextSlot = terminalId ? { kind: 'terminal', terminalId } : { kind: 'terminal' };
  } else {
    nextSlot = { kind: 'browser', tabId: target ?? 'browser' };
  }

  slots[slotIndex] = nextSlot;
  const nextSlotKeys = extractChatSlotKeys(slots);
  set({ splitSlots: slots, splitSlotKeys: nextSlotKeys });
  syncChatTabKeysForHost(state.splitLayout, slots);
}

export function dockToSplitPane(slot: SplitSlotDescriptor): void {
  const state = getState();
  const nextLayout: SplitLayoutKind = state.splitLayout === 'single' ? 'cols-2' : state.splitLayout;
  const slots = normalizeSlotDescriptors(state.splitSlots, state.splitSlotKeys);
  if (slots.length === 0) {
    slots.push(slot);
  } else {
    slots[0] = slot;
  }
  const nextSlotKeys = extractChatSlotKeys(slots);
  set({ splitLayout: nextLayout, splitSlots: slots, splitSlotKeys: nextSlotKeys });
  syncChatTabKeysForHost(nextLayout, slots);
}

export function closeSplitPane(slotIndex: number): void {
  const state = getState();
  const currentSlots = normalizeSlotDescriptors(state.splitSlots, state.splitSlotKeys);
  const nextSlots = currentSlots.filter((_, i) => i !== slotIndex);
  const nextLayout = layoutForSecondaryCount(nextSlots.length);
  const nextSlotKeys = extractChatSlotKeys(nextSlots);
  set({ splitLayout: nextLayout, splitSlots: nextSlots, splitSlotKeys: nextSlotKeys });
  syncChatTabKeysForHost(nextLayout, nextSlots);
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

export function requestOpenPromptApp(command: ChatCommand): void {
  set({ pendingPromptApp: command });
}

export function consumePendingPromptApp(): void {
  if (getState().pendingPromptApp !== undefined) {
    set({ pendingPromptApp: undefined });
  }
}
