import type { HostToWebview, Item } from '@harness-deck/shared';
import { imageKey, pushLocalToast, requestPrefill, trimMarkdownImageCache } from '../actions/chat.ts';
import { computeWorkflowDraftScopePatch } from '../actions/workflowDraft.ts';
import {
  clearMarkdownImageRevalidation,
  computeWorkspaceBucketSwap,
  getLedger,
  getState,
  matchesActiveSessionScope,
  recordVanishGuardHit,
  set,
} from '../core.ts';
import type { MarkdownImageEntry } from '../types.ts';

export type ChatHostMessage = Extract<
  HostToWebview,
  {
    type:
      | 'session'
      | 'models'
      | 'interactions'
      | 'permissions'
      | 'workspace'
      | 'context'
      | 'commands'
      | 'fileCandidates'
      | 'items'
      | 'toast'
      | 'focusComposer'
      | 'attachImages'
      | 'restoreDraft'
      | 'imageData'
      | 'markdownImageData'
      | 'diffOpened'
      | 'navigateToSession'
      | 'sessionCheckpoints';
  }
>;

const MAX_IMAGE_CACHE = 64;

export function trimImageCache(
  cache: Readonly<Record<string, string>>,
  items: readonly Item[],
): Readonly<Record<string, string>> {
  const keys = Object.keys(cache);
  if (keys.length <= MAX_IMAGE_CACHE) return cache;

  const pinned = new Set<string>();
  for (const item of items) {
    if (item.kind !== 'user' || !item.images?.length) continue;
    for (const img of item.images) {
      const k = imageKey(img);
      if (k && Object.prototype.hasOwnProperty.call(cache, k)) pinned.add(k);
    }
  }

  const next: Record<string, string> = {};
  for (const key of pinned) {
    next[key] = cache[key]!;
  }
  const remaining = Math.max(0, MAX_IMAGE_CACHE - pinned.size);
  if (remaining > 0) {
    const unpinned = keys.filter((k) => !pinned.has(k));
    for (const key of unpinned.slice(unpinned.length - remaining)) {
      next[key] = cache[key]!;
    }
  }
  return next;
}

export function handleChatMessage(message: ChatHostMessage): void {
  const state = getState();
  switch (message.type) {
    case 'session': {
      if (message.backendId && state.backends.active && message.backendId !== state.backends.active) {
        return;
      }
      const nextSessionKey = message.payload.id ?? message.sessionKey ?? state.sessionKey;
      const workspaceSwap = computeWorkspaceBucketSwap(state.projects, state.tabs, message.payload);
      const draftScopePatch = computeWorkflowDraftScopePatch(state, {
        backendId: message.backendId ?? state.backends.active,
        sessionId: message.payload.id,
        tabKey: state.tabs.active,
      });
      set({
        session: message.payload,
        sessionKey: nextSessionKey,
        ...draftScopePatch,
        ...(workspaceSwap ?? {}),
      });
      return;
    }
    case 'models':
      if (!matchesActiveSessionScope(message)) return;
      set({ models: message.payload });
      return;
    case 'interactions':
      if (!matchesActiveSessionScope(message)) return;
      set({ interactions: message.payload });
      return;
    case 'permissions':
      if (!matchesActiveSessionScope(message)) return;
      set({ permissions: message.payload });
      return;
    case 'workspace':
      if (!matchesActiveSessionScope(message)) return;
      set({ workspace: message.payload });
      return;
    case 'context':
      if (!matchesActiveSessionScope(message)) return;
      set({ context: message.payload });
      return;
    case 'navigateToSession':
      set({
        activeModule: 'sessions',
        moduleExplicit: true,
        settingsOpen: false,
        markdownPreview: undefined,
        diffContent: undefined,
      });
      return;
    case 'imageData': {
      const attachmentId = message.payload.attachmentId;
      const nextImages: Record<string, string> = {};
      for (const [k, v] of Object.entries(state.images)) {
        if (k !== attachmentId) nextImages[k] = v;
      }
      nextImages[attachmentId] = message.payload.dataUrl ?? 'error';
      set({ images: trimImageCache(nextImages, state.items) });
      return;
    }
    case 'markdownImageData': {
      const { src, dataUrl, resolvedPath, version, unchanged, error } = message.payload;
      clearMarkdownImageRevalidation(src);
      const prev = state.markdownImages[src];
      if (unchanged && prev?.status === 'loaded' && prev.dataUrl) {
        if ((version && version !== prev.version) || (resolvedPath && resolvedPath !== prev.resolvedPath)) {
          set({
            markdownImages: trimMarkdownImageCache({
              ...state.markdownImages,
              [src]: {
                ...prev,
                ...(resolvedPath ? { resolvedPath } : {}),
                ...(version ? { version } : {}),
              },
            }),
          });
        }
        return;
      }
      const entry: MarkdownImageEntry = dataUrl
        ? {
            status: 'loaded',
            dataUrl,
            ...(resolvedPath ? { resolvedPath } : {}),
            ...(version ? { version } : {}),
          }
        : { status: 'error', ...(resolvedPath ? { resolvedPath } : {}), ...(error ? { error } : {}) };
      const nextCache: Record<string, MarkdownImageEntry> = {
        ...state.markdownImages,
        [src]: entry,
      };
      // 同步刷新缓存里指向同一物理文件的不同写法（如相对路径与 file:// URI），避免上下预览不一致
      if (resolvedPath && entry.status === 'loaded') {
        for (const [otherSrc, otherEntry] of Object.entries(state.markdownImages)) {
          if (otherSrc !== src && otherEntry.resolvedPath === resolvedPath) {
            nextCache[otherSrc] = entry;
          }
        }
      }
      set({
        markdownImages: trimMarkdownImageCache(nextCache),
      });
      return;
    }
    case 'diffOpened':
      if (state.openingDiff?.token === message.payload.token) set({ openingDiff: undefined });
      return;
    case 'commands':
      set({ commands: message.payload });
      return;
    case 'fileCandidates':
      if (message.payload.requestId >= state.fileCandidates.requestId) {
        set({ fileCandidates: message.payload });
      }
      return;
    case 'items': {
      const patch = message.payload;
      const ledger = getLedger();
      if (patch.reset) {
        const reason = patch.reason ?? 'reset';
        const reconciled = ledger.reconcileSnapshot({
          sessionKey: patch.sessionKey,
          prevSessionKey: state.sessionKey,
          prevItems: state.items,
          incomingItems: patch.upsert,
          reason,
          snapshotAt: patch.snapshotAt,
        });
        if (reconciled.ignored) return;
        const guardReason = reconciled.downgradedReset ? 'sync' : reason;
        const guard = ledger.checkVanishGuard({
          sessionKey: patch.sessionKey,
          prevSessionKey: state.sessionKey,
          prevItems: state.items,
          nextItems: reconciled.items,
          reason: guardReason,
        });
        if (guard.triggered) {
          const hitCount = recordVanishGuardHit(guard.vanishedIds);
          console.warn('[Halo VanishGuard]', {
            source: 'items',
            sessionKey: patch.sessionKey,
            reason: guardReason,
            vanishedIds: guard.vanishedIds,
            totalHits: hitCount,
          });
          set({ sessionKey: patch.sessionKey, items: guard.healedItems, vanishGuardHits: hitCount });
          return;
        }
        set({ sessionKey: patch.sessionKey, items: reconciled.items });
        return;
      }
      const applied = ledger.applyIncrementalPatch({
        sessionKey: patch.sessionKey,
        prevSessionKey: state.sessionKey,
        prevItems: state.items,
        order: patch.order,
        upsert: patch.upsert,
      });
      if (applied.ignored) return;
      set({ items: applied.items });
      return;
    }
    case 'toast':
      pushLocalToast(message.payload.level, message.payload.text);
      return;
    case 'focusComposer':
      set({ activeModule: 'sessions', moduleExplicit: true, settingsOpen: false, focusRequests: state.focusRequests + 1 });
      return;
    case 'attachImages': {
      if (message.payload.tabKey && state.tabs.active && message.payload.tabKey !== state.tabs.active) {
        return;
      }
      const nextImages: Record<string, string> = { ...state.images };
      for (const image of message.payload.images) {
        const key = `local:${image.localId}`;
        delete nextImages[key];
        nextImages[key] = `data:${image.mediaType};base64,${image.data}`;
      }
      set({
        images: trimImageCache(nextImages, state.items),
        pendingImages: { images: message.payload.images, n: state.pendingImages.n + 1 },
      });
      return;
    }
    case 'restoreDraft':
      if (message.payload.tabKey && state.tabs.active && message.payload.tabKey !== state.tabs.active) {
        return;
      }
      requestPrefill(message.payload.text, 'restore');
      return;
    case 'sessionCheckpoints':
      if (
        state.session.id === message.payload.sessionId &&
        (!message.payload.backendId || !state.backends.active || message.payload.backendId === state.backends.active)
      ) {
        set({
          session: {
            ...state.session,
            checkpoints: message.payload.turns,
          },
        });
      }
      return;
  }
}
