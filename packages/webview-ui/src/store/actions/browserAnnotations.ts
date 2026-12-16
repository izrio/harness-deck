import type { BrowserElementAnnotation, PromptImage } from '@harness-deck/shared';
import {
  browserAnnotationKey,
  canonicalBrowserUrl,
  dedupeBrowserAnnotations,
  MAX_BROWSER_ANNOTATIONS,
} from '../../lib/browserAnnotations.ts';
import { loadState, postToHost, saveState } from '../../vscode.ts';
import { getState, set } from '../core.ts';

function activeDraftTabKey(): string {
  return getState().tabs.active || '__default__';
}

export function persistBrowserAnnotations(byTab: Readonly<Record<string, readonly BrowserElementAnnotation[]>>): void {
  try {
    saveState({ browserAnnotationsByTab: byTab });
  } catch {
    // 忽略测试或受限环境下的本地状态持久化失败
  }
}

export function hydrateBrowserAnnotations(): void {
  if (Object.keys(getState().browserAnnotationsByTab).length > 0) return;
  try {
    const saved = loadState().browserAnnotationsByTab;
    if (saved && typeof saved === 'object' && Object.keys(saved).length > 0) {
      set({ browserAnnotationsByTab: saved });
    }
  } catch {
    // ignore
  }
}

export function addBrowserAnnotation(
  annotation: BrowserElementAnnotation,
  options?: {
    readonly tabKey?: string;
    readonly focusComposer?: boolean;
    readonly switchToSessions?: boolean;
    readonly image?: PromptImage;
  },
): { readonly added: boolean; readonly updated: boolean; readonly limitReached: boolean } {
  const state = getState();
  const key = options?.tabKey || activeDraftTabKey();
  const current = state.browserAnnotationsByTab[key] ?? [];
  const targetKey = browserAnnotationKey(annotation);
  const existingIndex = current.findIndex((item) => browserAnnotationKey(item) === targetKey);
  let nextList: readonly BrowserElementAnnotation[];
  let result: { readonly added: boolean; readonly updated: boolean; readonly limitReached: boolean };
  if (existingIndex >= 0) {
    const copy = [...current];
    copy[existingIndex] = { ...annotation, id: current[existingIndex]!.id };
    nextList = copy;
    result = { added: false, updated: true, limitReached: false };
  } else if (current.length >= MAX_BROWSER_ANNOTATIONS) {
    return { added: false, updated: false, limitReached: true };
  } else {
    nextList = [...current, annotation];
    result = { added: true, updated: false, limitReached: false };
  }
  const byTab = { ...state.browserAnnotationsByTab, [key]: nextList };
  persistBrowserAnnotations(byTab);
  const nextImages = options?.image
    ? {
        ...state.images,
        [`local:${options.image.localId}`]: `data:${options.image.mediaType};base64,${options.image.data}`,
      }
    : state.images;
  set({
    browserAnnotationsByTab: byTab,
    ...(options?.switchToSessions
      ? { activeModule: 'sessions', moduleExplicit: true, settingsOpen: false }
      : {}),
    ...(options?.image
      ? {
          images: nextImages,
          pendingImages: { images: [options.image], n: state.pendingImages.n + 1 },
        }
      : {}),
    ...(options?.focusComposer ? { focusRequests: state.focusRequests + 1 } : {}),
  });
  return result;
}

export function removeBrowserAnnotation(annotationId: string, tabKey?: string): void {
  const state = getState();
  const key = tabKey || activeDraftTabKey();
  const current = state.browserAnnotationsByTab[key] ?? [];
  const next = current.filter((item) => item.id !== annotationId);
  if (next.length === current.length) return;
  const byTab = { ...state.browserAnnotationsByTab };
  if (next.length > 0) byTab[key] = next;
  else delete byTab[key];
  persistBrowserAnnotations(byTab);
  set({ browserAnnotationsByTab: byTab });
}

export function clearBrowserAnnotations(tabKey?: string): void {
  const state = getState();
  const key = tabKey || activeDraftTabKey();
  if (!(key in state.browserAnnotationsByTab)) return;
  const byTab = { ...state.browserAnnotationsByTab };
  delete byTab[key];
  persistBrowserAnnotations(byTab);
  set({ browserAnnotationsByTab: byTab });
}

/** 清理当前草稿标签内与指定页面 URL 关联的标注引用（用于重新单选替换当前页面选中元素）。 */
export function clearBrowserAnnotationsForTabUrl(url?: string, tabKey?: string): void {
  const state = getState();
  const key = tabKey || activeDraftTabKey();
  const current = state.browserAnnotationsByTab[key] ?? [];
  if (current.length === 0) return;
  const canonical = url && url !== 'about:blank' ? canonicalBrowserUrl(url) : undefined;
  const filtered = canonical
    ? current.filter((item) => canonicalBrowserUrl(item.url) !== canonical)
    : [];
  if (filtered.length === current.length) return;
  const byTab = { ...state.browserAnnotationsByTab };
  if (filtered.length > 0) byTab[key] = filtered;
  else delete byTab[key];
  persistBrowserAnnotations(byTab);
  set({ browserAnnotationsByTab: byTab });
}

/** 清理与指定页面 URL 关联的标注引用（用于页面刷新、跳转或关闭浏览器时同步取消选中）。 */
export function clearBrowserAnnotationsForUrl(url?: string): void {
  const state = getState();
  const entries = Object.entries(state.browserAnnotationsByTab);
  if (entries.length === 0) return;
  const canonical = url && url !== 'about:blank' ? canonicalBrowserUrl(url) : undefined;
  let changed = false;
  const nextByTab: Record<string, readonly BrowserElementAnnotation[]> = {};
  for (const [tabKey, list] of entries) {
    const filtered = canonical
      ? list.filter((item) => canonicalBrowserUrl(item.url) !== canonical)
      : [];
    if (filtered.length !== list.length) changed = true;
    if (filtered.length > 0) {
      nextByTab[tabKey] = filtered;
    }
  }
  if (!changed) return;
  persistBrowserAnnotations(nextByTab);
  set({ browserAnnotationsByTab: nextByTab });
}

export function restoreBrowserAnnotations(
  annotations: readonly BrowserElementAnnotation[],
  tabKey?: string,
): void {
  if (annotations.length === 0) return;
  const state = getState();
  const key = tabKey || activeDraftTabKey();
  const current = state.browserAnnotationsByTab[key] ?? [];
  const merged = dedupeBrowserAnnotations([...annotations, ...current]);
  const byTab = { ...state.browserAnnotationsByTab, [key]: merged };
  persistBrowserAnnotations(byTab);
  set({ browserAnnotationsByTab: byTab });
}

export function setActiveBrowserSelection(annotation: BrowserElementAnnotation | undefined): void {
  const state = getState();
  const nextKey = annotation ? browserAnnotationKey(annotation) : undefined;
  set({
    activeBrowserSelection: annotation,
    activeBrowserSelectionExcludedKey:
      nextKey && state.activeBrowserSelectionExcludedKey === nextKey
        ? state.activeBrowserSelectionExcludedKey
        : undefined,
  });
}

export function toggleActiveBrowserSelectionExcluded(): void {
  const state = getState();
  const active = state.activeBrowserSelection;
  if (!active) return;
  const key = browserAnnotationKey(active);
  set({
    activeBrowserSelectionExcludedKey:
      state.activeBrowserSelectionExcludedKey === key ? undefined : key,
  });
}

export function clearActiveBrowserSelection(notifyHost = false): void {
  set({
    activeBrowserSelection: undefined,
    activeBrowserSelectionExcludedKey: undefined,
  });
  if (notifyHost) {
    postToHost({ type: 'browserClearSelection', payload: {} });
  }
}

/** 将浏览器元素或 Markdown 选区批注追加到对话输入框，可选附带裁剪截图并切回对话面板。 */
export function injectAnnotationToComposer(input: {
  readonly text: string;
  readonly image?: PromptImage;
  readonly annotation?: BrowserElementAnnotation;
  readonly closePreview?: boolean;
}): void {
  if (input.annotation) {
    addBrowserAnnotation(input.annotation, {
      focusComposer: true,
      switchToSessions: true,
      ...(input.image ? { image: input.image } : {}),
    });
    if (input.text.trim()) {
      set({
        ...(input.closePreview ? { markdownPreview: undefined } : {}),
        prefill: { text: input.text, n: getState().prefill.n + 1, mode: 'append' },
      });
    } else if (input.closePreview) {
      set({ markdownPreview: undefined });
    }
    return;
  }
  const state = getState();
  const nextImages = input.image
    ? {
        ...state.images,
        [`local:${input.image.localId}`]: `data:${input.image.mediaType};base64,${input.image.data}`,
      }
    : state.images;
  set({
    activeModule: 'sessions',
    moduleExplicit: true,
    settingsOpen: false,
    ...(input.closePreview ? { markdownPreview: undefined } : {}),
    prefill: { text: input.text, n: state.prefill.n + 1, mode: 'append' },
    ...(input.image
      ? {
          images: nextImages,
          pendingImages: { images: [input.image], n: state.pendingImages.n + 1 },
        }
      : {}),
    focusRequests: state.focusRequests + 1,
  });
}
