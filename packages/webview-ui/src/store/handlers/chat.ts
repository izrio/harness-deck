import type { HostToWebview, Item } from '@harness-deck/shared';
import { pushLocalToast, requestPrefill, trimMarkdownImageCache } from '../actions/chat.ts';
import { computeWorkspaceBucketSwap, getState, matchesActiveSessionScope, set } from '../core.ts';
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

export function handleChatMessage(message: ChatHostMessage): void {
  const state = getState();
  switch (message.type) {
    case 'session': {
      if (message.backendId && state.backends.active && message.backendId !== state.backends.active) {
        return;
      }
      const nextSessionKey = message.payload.id ?? message.sessionKey ?? state.sessionKey;
      const workspaceSwap = computeWorkspaceBucketSwap(state.projects, state.tabs, message.payload);
      set({
        session: message.payload,
        sessionKey: nextSessionKey,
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
    case 'imageData':
      set({ images: { ...state.images, [message.payload.attachmentId]: message.payload.dataUrl ?? 'error' } });
      return;
    case 'markdownImageData': {
      const { src, dataUrl, resolvedPath, error } = message.payload;
      const entry: MarkdownImageEntry = dataUrl
        ? { status: 'loaded', dataUrl, ...(resolvedPath ? { resolvedPath } : {}) }
        : { status: 'error', ...(resolvedPath ? { resolvedPath } : {}), ...(error ? { error } : {}) };
      set({
        markdownImages: trimMarkdownImageCache({
          ...state.markdownImages,
          [src]: entry,
        }),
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
      if (patch.reset) {
        set({ sessionKey: patch.sessionKey, items: patch.upsert });
        return;
      }
      // 不属于当前会话的增量（切换会话的瞬间）直接丢弃，等下一次 reset
      if (patch.sessionKey !== state.sessionKey) return;
      const byId = new Map(state.items.map((item) => [item.id, item]));
      for (const item of patch.upsert) byId.set(item.id, item);
      set({ items: patch.order.map((id) => byId.get(id)).filter((item): item is Item => item !== undefined) });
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
      const nextImages = { ...state.images };
      for (const image of message.payload.images) {
        nextImages[`local:${image.localId}`] = `data:${image.mediaType};base64,${image.data}`;
      }
      set({
        images: nextImages,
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
