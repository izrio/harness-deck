/**
 * 宿主侧跨底层长期记忆模块（MemoryModule）：
 * - 封装本地透明可编辑的 `MemoryStore` 与内置 `halo-memory` MCP 服务（`MemoryMcpServer`）；
 * - 按会话作用域键（`${backendId}:${sessionId}` / `tab:${tabKey}` / `draft:${backendId}`）跟踪 `incognito` 无痕态；
 * - 处理全部 `memory*` 与 `setSessionIncognito` 消息并同步下发 `MemoryState` 快照。
 */
import { join } from 'node:path';
import type {
  HostToWebview,
  MemoryEntryView,
  MemoryScope,
  MemoryState,
  WebviewToHost,
} from '@harness-deck/shared';
import { t } from '../../i18n.ts';
import {
  findDuplicatesAndPruneCandidates,
  MemoryMcpServer,
  MemoryStore,
  ensureMemoryMcpBridgeScript,
  type MemoryEntry,
  type MemoryMcpRequestContext,
} from '../../memory/index.ts';

export interface MemoryModuleDeps {
  readonly storageRoot: string;
  /** 本机跨端共享同步目录；设置后 `memory.json` 落在共享目录并开启跨进程实时监听与一次性旧数据迁移。 */
  readonly sharedSyncRoot?: string;
  readonly version?: string;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly getWorkspacePath: () => string;
  readonly getCurrentSessionKey: () => string;
  readonly isDisposed?: () => boolean;
  readonly writeClipboard?: (text: string) => Promise<void>;
  readonly onIncognitoChanged?: (sessionKey: string, incognito: boolean) => void;
  readonly onEnabledChanged?: (enabled: boolean) => void;
}

export interface MemoryModule {
  readonly initialLoaded: Promise<void>;
  readonly store: MemoryStore;
  readonly mcpServer: MemoryMcpServer;
  readonly isEnabled: () => boolean;
  readonly isIncognito: (sessionKey?: string) => boolean;
  readonly setIncognito: (sessionKey: string, incognito: boolean) => void;
  readonly rebindSessionKey: (oldKey: string, newKey: string) => void;
  readonly getMcpInfo: () => { readonly url?: string; readonly token: string; readonly bridgeScriptPath?: string };
  readonly ensureMcpReady: () => Promise<void>;
  readonly buildAutoRetrievedContext: (userText: string, sessionKey?: string) => string | undefined;
  readonly getState: (sessionKey?: string) => MemoryState;
  readonly push: () => void;
  readonly handleMessage: (message: WebviewToHost) => boolean;
  readonly dispose: () => Promise<void>;
}

function toEntryView(entry: MemoryEntry): MemoryEntryView {
  return {
    id: entry.id,
    content: entry.content,
    scope: entry.scope,
    ...(entry.projectPath ? { projectPath: entry.projectPath } : {}),
    importance: entry.importance,
    durability: entry.durability,
    tags: entry.tags,
    source: entry.source,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    ...(entry.lastAccessedAt !== undefined ? { lastAccessedAt: entry.lastAccessedAt } : {}),
    accessCount: entry.accessCount,
  };
}

const MAX_INCOGNITO_SESSIONS = 256;
const MAX_AUTO_MEMORY_CONTEXT_CHARS = 2_000;

export function createMemoryModule(deps: MemoryModuleDeps): MemoryModule {
  const { storageRoot, sharedSyncRoot, post, log } = deps;
  const legacyFilePath = join(storageRoot, 'memory.json');
  const store = new MemoryStore({
    filePath: sharedSyncRoot ? join(sharedSyncRoot, 'memory.json') : legacyFilePath,
    ...(sharedSyncRoot
      ? {
          watchExternal: true,
          legacyFilePath,
          migrationMarkerPath: join(storageRoot, '.memory-migrated-v1'),
        }
      : {}),
    log,
  });

  const incognitoBySession = new Set<string>();
  let currentQuery: string | undefined;
  let currentScopeFilter: MemoryScope | undefined;
  let lastTidyAt: number | undefined;
  let lastError: string | undefined;
  let mcpBridgePath: string | undefined;
  let disposed = false;

  const isDisposed = (): boolean => disposed || Boolean(deps.isDisposed?.());

  const addIncognitoKey = (key: string): void => {
    if (incognitoBySession.has(key)) return;
    while (incognitoBySession.size >= MAX_INCOGNITO_SESSIONS) {
      const oldest = incognitoBySession.values().next().value;
      if (oldest === undefined) break;
      incognitoBySession.delete(oldest);
    }
    incognitoBySession.add(key);
  };

  const isIncognito = (sessionKey?: string): boolean => {
    const key = sessionKey ?? deps.getCurrentSessionKey();
    if (!key) return false;
    return incognitoBySession.has(key);
  };

  const resolveContext = (callerBackendId?: string, sessionId?: string): MemoryMcpRequestContext => {
    const projectPath = deps.getWorkspacePath();
    let incognito = false;
    if (callerBackendId && sessionId) {
      incognito = isIncognito(`${callerBackendId}:${sessionId}`);
    } else if (sessionId) {
      for (const k of incognitoBySession) {
        if (k === sessionId || k.endsWith(`:${sessionId}`)) {
          incognito = true;
          break;
        }
      }
    } else {
      incognito = isIncognito();
    }
    return {
      ...(projectPath ? { projectPath } : {}),
      incognito,
    };
  };

  const mcpServer = new MemoryMcpServer({
    store,
    resolveContext,
    ...(deps.version ? { version: deps.version } : {}),
    log,
  });

  const ensureMcpReady = async (): Promise<void> => {
    if (isDisposed() || !store.getConfig().enabled) return;
    try {
      await mcpServer.ensureStarted();
      if (!mcpBridgePath) {
        mcpBridgePath = await ensureMemoryMcpBridgeScript(storageRoot);
      }
    } catch (error) {
      log(`启动内置记忆 MCP 服务失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const buildAutoRetrievedContext = (userText: string, sessionKey?: string): string | undefined => {
    const config = store.getConfig();
    if (!config.enabled || !config.autoRetrieve || isIncognito(sessionKey)) {
      return undefined;
    }
    const trimmed = userText.trim();
    if (trimmed.length < 2) {
      return undefined;
    }
    const hits = store.search(trimmed, {
      projectPath: deps.getWorkspacePath(),
      maxResults: config.maxRetrieved,
      minScore: config.minScore,
      recordAccess: true,
      incognito: false,
    });
    if (hits.length === 0) {
      return undefined;
    }

    const header = '<halo_memories>\n';
    const footer = '\n</halo_memories>';
    const budget = MAX_AUTO_MEMORY_CONTEXT_CHARS - header.length - footer.length;
    const lines: string[] = [];
    let used = 0;
    for (const hit of hits) {
      const scope = hit.entry.scope === 'project' ? 'project' : 'global';
      const content = hit.entry.content
        .replace(/\s+/gu, ' ')
        .replace(/<\/?halo_memories\b[^>]*>/giu, '[halo_memories]')
        .trim();
      if (!content) continue;
      const line = `- [${scope}] ${content}`;
      const needed = line.length + (lines.length > 0 ? 1 : 0);
      if (lines.length === 0 && needed > budget) {
        const prefix = `- [${scope}] `;
        if (budget > prefix.length + 1) {
          lines.push(`${prefix}${content.slice(0, budget - prefix.length - 1)}…`);
        }
        break;
      }
      if (used + needed > budget) break;
      lines.push(line);
      used += needed;
    }
    if (lines.length === 0) {
      return undefined;
    }
    return `${header}${lines.join('\n')}${footer}`;
  };

  const getState = (sessionKey?: string): MemoryState => {
    const config = store.getConfig();
    const projectPath = deps.getWorkspacePath();
    const incognito = isIncognito(sessionKey);
    const trimmedQuery = currentQuery?.trim();
    const items =
      trimmedQuery && config.enabled && !incognito
        ? store
            .search(trimmedQuery, {
              projectPath,
              scope: currentScopeFilter ?? 'all',
              recordAccess: false,
              incognito: false,
            })
            .map((hit) => toEntryView(hit.entry))
        : store
            .list({
              scope: currentScopeFilter ?? 'all',
              ...(projectPath ? { projectPath } : {}),
              includeAllProjects: false,
            })
            .map(toEntryView);
    const stats = store.getStats();
    return {
      enabled: config.enabled,
      incognito,
      config,
      items,
      stats: {
        total: stats.total,
        globalCount: stats.globalCount,
        projectCount: stats.projectCount,
        permanentCount: stats.permanentCount,
        temporaryCount: stats.temporaryCount,
        projectCounts: stats.projectCounts,
        filePath: stats.filePath,
        maxMemories: stats.maxMemories,
      },
      ...(trimmedQuery ? { query: trimmedQuery } : {}),
      ...(lastTidyAt !== undefined ? { lastTidyAt } : {}),
      ...(lastError ? { error: lastError } : {}),
    };
  };

  const push = (): void => {
    if (isDisposed()) return;
    post({ type: 'memory', payload: getState() });
  };

  const setIncognito = (sessionKey: string, incognito: boolean): void => {
    if (!sessionKey) return;
    if (incognito) {
      addIncognitoKey(sessionKey);
    } else {
      incognitoBySession.delete(sessionKey);
    }
    deps.onIncognitoChanged?.(sessionKey, incognito);
    push();
  };

  const rebindSessionKey = (oldKey: string, newKey: string): void => {
    if (!oldKey || !newKey || oldKey === newKey) return;
    if (incognitoBySession.delete(oldKey)) {
      addIncognitoKey(newKey);
    }
  };

  const unsubscribe = store.onChange(() => {
    if (isDisposed()) return;
    push();
  });

  const initialLoaded = store.load().then(async () => {
    if (isDisposed()) return;
    if (store.getConfig().enabled) {
      await ensureMcpReady();
    }
    push();
  });

  const handleMessage = (message: WebviewToHost): boolean => {
    if (message.type === 'setSessionIncognito') {
      const key = deps.getCurrentSessionKey();
      const next = Boolean(message.payload.incognito);
      setIncognito(key, next);
      post({
        type: 'toast',
        payload: { level: 'info', text: t(next ? 'memory.incognitoEnabled' : 'memory.incognitoDisabled') },
      });
      return true;
    }

    if (message.type === 'memoryAdd') {
      lastError = undefined;
      try {
        const incognito = isIncognito();
        const projectPath = message.payload.projectPath?.trim() || deps.getWorkspacePath();
        const scope: MemoryScope = message.payload.scope ?? (projectPath ? 'project' : 'global');
        store.add({
          content: message.payload.content,
          scope,
          ...(scope === 'project' && projectPath ? { projectPath } : {}),
          ...(message.payload.importance !== undefined ? { importance: message.payload.importance } : {}),
          ...(message.payload.durability ? { durability: message.payload.durability } : {}),
          ...(message.payload.tags ? { tags: message.payload.tags } : {}),
          source: message.payload.source ?? 'manual',
          incognito,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        lastError = msg;
        post({ type: 'toast', payload: { level: 'error', text: msg } });
        push();
      }
      return true;
    }

    if (message.type === 'memoryUpdate') {
      lastError = undefined;
      try {
        const incognito = isIncognito();
        const existing = store.get(message.payload.id);
        const projectPath =
          message.payload.scope === 'project' ? existing?.projectPath || deps.getWorkspacePath() : undefined;
        store.update(message.payload.id, {
          ...(message.payload.content !== undefined ? { content: message.payload.content } : {}),
          ...(message.payload.scope !== undefined ? { scope: message.payload.scope } : {}),
          ...(projectPath ? { projectPath } : {}),
          ...(message.payload.importance !== undefined ? { importance: message.payload.importance } : {}),
          ...(message.payload.durability !== undefined ? { durability: message.payload.durability } : {}),
          ...(message.payload.tags !== undefined ? { tags: message.payload.tags } : {}),
          incognito,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        lastError = msg;
        post({ type: 'toast', payload: { level: 'error', text: msg } });
        push();
      }
      return true;
    }

    if (message.type === 'memoryDelete') {
      lastError = undefined;
      store.remove(message.payload.id);
      return true;
    }

    if (message.type === 'memoryClear') {
      lastError = undefined;
      const scope = message.payload.scope;
      const projectPath = scope === 'project' ? deps.getWorkspacePath() : undefined;
      const removed = store.clear(
        scope ? { scope, ...(projectPath ? { projectPath } : {}) } : undefined,
      );
      post({ type: 'toast', payload: { level: 'info', text: t('memory.cleared', removed) } });
      push();
      return true;
    }

    if (message.type === 'memoryTidy') {
      lastError = undefined;
      if (message.payload.dryRun) {
        const plan = findDuplicatesAndPruneCandidates(store.list({ includeAllProjects: true }));
        const duplicates = plan.merges.reduce((sum, g) => sum + g.dropIds.length, 0);
        post({
          type: 'toast',
          payload: { level: 'info', text: t('memory.tidyPreview', duplicates, plan.prunes.length) },
        });
        return true;
      }
      const result = store.tidy();
      lastTidyAt = Date.now();
      post({
        type: 'toast',
        payload: { level: 'info', text: t('memory.tidied', result.mergedEntriesRemoved, result.prunedExpired) },
      });
      push();
      return true;
    }

    if (message.type === 'memoryUpdateConfig') {
      lastError = undefined;
      const prevEnabled = store.getConfig().enabled;
      const next = store.updateConfig(message.payload);
      if (next.enabled !== prevEnabled) {
        void (async () => {
          if (next.enabled) {
            await ensureMcpReady();
          } else {
            await mcpServer.stop();
          }
          deps.onEnabledChanged?.(next.enabled);
        })();
      }
      return true;
    }

    if (message.type === 'memoryRefresh') {
      lastError = undefined;
      currentQuery = message.payload.query;
      currentScopeFilter = message.payload.scope;
      push();
      return true;
    }

    if (message.type === 'memoryExport') {
      lastError = undefined;
      const stats = store.getStats();
      if (stats.total === 0) {
        post({ type: 'toast', payload: { level: 'info', text: t('memory.exportEmpty') } });
        return true;
      }
      const markdown = store.exportMarkdown();
      if (deps.writeClipboard) {
        void deps
          .writeClipboard(markdown)
          .then(() => {
            if (!isDisposed()) {
              post({ type: 'toast', payload: { level: 'info', text: t('memory.exported', stats.total) } });
            }
          })
          .catch((error) => {
            const msg = error instanceof Error ? error.message : String(error);
            log(`导出记忆到剪贴板失败：${msg}`);
            if (!isDisposed()) {
              post({ type: 'toast', payload: { level: 'error', text: msg } });
            }
          });
      }
      return true;
    }

    return false;
  };

  return {
    initialLoaded,
    store,
    mcpServer,
    isEnabled: () => store.getConfig().enabled,
    isIncognito,
    setIncognito,
    rebindSessionKey,
    getMcpInfo: () => ({
      ...(mcpServer.url ? { url: mcpServer.url } : {}),
      token: mcpServer.token,
      ...(mcpBridgePath ? { bridgeScriptPath: mcpBridgePath } : {}),
    }),
    ensureMcpReady,
    buildAutoRetrievedContext,
    getState,
    push,
    handleMessage,
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      await store.flush().catch(() => undefined);
      store.dispose();
      await mcpServer.stop();
    },
  };
}
